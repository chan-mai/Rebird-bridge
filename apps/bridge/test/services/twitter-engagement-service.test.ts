import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { deletionConfirmDelay, MirroredPostDeletionService } from '../../src/services/mirrored-post-deletion-service.ts';
import { ProxyActorService } from '../../src/services/proxy-actor-service.ts';
import { ReferencedPostService } from '../../src/services/referenced-post-service.ts';
import { engagementInterval, engagementWindow, TwitterEngagementService } from '../../src/services/twitter-engagement-service.ts';
import { createClock } from '../support/clock.ts';
import {
	createTestRepositories,
	remoteActor,
	required,
	seedProxyActor,
	seedTwitterAccount,
	seedUser,
	seedVerifiedFediverseAccount,
} from '../support/database.ts';
import { FakeFediverse, FakePublicTwitter, FakeTwitter, publicProfile, twitterPost } from '../support/fakes.ts';

import type { TwitterAction } from '../../src/entities/twitter-action.ts';
import type { TestRepositories } from '../support/database.ts';

const ownTwitterId = '1234567890';
const postId = '1900000000000000100';
const noteId = 'https://social.example/notes/1';
const alice = remoteActor('alice');

describe('TwitterEngagementService', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let publicTwitter: FakePublicTwitter;
	let fediverse: FakeFediverse;
	let clock: ReturnType<typeof createClock>;
	let service: TwitterEngagementService;

	beforeEach(() => {
		repositories = createTestRepositories();
		twitter = new FakeTwitter();
		publicTwitter = new FakePublicTwitter();
		publicTwitter.profiles.set('555', publicProfile({ id: '555', screenName: 'replier', name: 'Replier' }));
		fediverse = new FakeFediverse();
		clock = createClock();
		const proxyActorLookup = new ProxyActorService({ proxyActors: repositories.proxyActors, publicTwitter, now: clock.now });
		const references = new ReferencedPostService({ ...repositories, proxyActorLookup, fediverse, now: clock.now });
		const deletions = new MirroredPostDeletionService({ ...repositories, publicTwitter, fediverse, now: clock.now });
		service = new TwitterEngagementService({
			...repositories,
			proxyActorLookup,
			references,
			twitter,
			fediverse,
			deletions,
			now: clock.now,
		});
		seedUser(repositories, 'user-1');
		seedVerifiedFediverseAccount(repositories, 'user-1', alice);
		seedTwitterAccount(repositories, 'user-1', { twitterUserId: ownTwitterId, screenName: 'rebird_test' });
	});

	afterEach(() => repositories.close());

	const seedPosted = (resultTwitterPostId = postId, fediverseObjectId = noteId): TwitterAction => {
		const action = required(
			repositories.twitterActions.start(
				{ userId: 'user-1', kind: 'post', twitterUserId: ownTwitterId, fediverseObjectId, targetTwitterPostId: null, text: 'hello' },
				clock.now(),
			) ?? undefined,
			'twitter action',
		);
		return required(repositories.twitterActions.markSucceeded(action.id, { resultTwitterPostId }, clock.now()), 'posted action');
	};
	const reply = (id: string, overrides: Partial<ReturnType<typeof twitterPost>> = {}) =>
		twitterPost({ id, authorId: '555', text: '@rebird_test nice post', isReply: true, ...overrides });

	describe('replies', () => {
		it('返信元のProxy Actorを作成, 元のFediverse投稿への返信として配送', async () => {
			seedPosted();
			twitter.replies.set(postId, [reply('1900000000000000101')]);

			await service.poll();

			const proxyActor = required(repositories.proxyActors.findByTwitterUserId('555'), 'proxy actor');
			expect(proxyActor).toMatchObject({ username: 'replier', displayName: 'Replier' });
			const mirrored = required(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000101'), 'mirrored reply');
			expect(mirrored).toMatchObject({
				text: 'nice post',
				audience: 'public',
				status: 'delivered',
				replyToObjectId: noteId,
				replyToActorId: alice.id,
				replyToActorHandle: alice.handle,
				replyToInboxUrl: alice.inboxUrl,
			});
			expect(fediverse.published).toEqual([
				{ proxyActorId: proxyActor.id, mirroredPostId: mirrored.id, twitterPostId: '1900000000000000101', recipients: undefined },
			]);
			expect(twitter.engagementCalls.map(call => call.session)).toEqual([{ accountId: 'twitter-user-1', twitterUserId: ownTwitterId }]);
		});

		it('既存のProxy Actorで返信を配送する時twitterCursorを更新しない', async () => {
			seedPosted();
			const existing = seedProxyActor(repositories, '555', 'replier');
			repositories.proxyActors.updatePollState(existing.id, { twitterCursor: '1900000000000000001' });
			twitter.replies.set(postId, [reply('1900000000000000101')]);

			await service.poll();

			expect(repositories.proxyActors.findById(existing.id)?.twitterCursor).toBe('1900000000000000001');
			expect(fediverse.published).toHaveLength(1);
		});

		it('同じ返信を重複配送せず1回だけ送信', async () => {
			seedPosted();
			twitter.replies.set(postId, [reply('1900000000000000101')]);

			await service.poll();
			await service.poll();

			expect(fediverse.published).toHaveLength(1);
		});

		it('本人, 鍵アカウント, リポスト, メンションのみ, Fediverse発の返信を除外', async () => {
			seedPosted();
			publicTwitter.profiles.set('556', publicProfile({ id: '556', screenName: 'other' }));
			const bridged = required(
				repositories.twitterActions.start(
					{
						userId: 'user-1',
						kind: 'reply',
						twitterUserId: ownTwitterId,
						fediverseObjectId: 'https://social.example/notes/2',
						targetTwitterPostId: postId,
						text: 'from fedi',
					},
					clock.now(),
				) ?? undefined,
				'reply action',
			);
			repositories.twitterActions.markSucceeded(bridged.id, { resultTwitterPostId: '1900000000000000106' }, clock.now());
			twitter.replies.set(postId, [
				reply('1900000000000000101', { authorId: ownTwitterId }),
				reply('1900000000000000102', { authorProtected: true }),
				reply('1900000000000000103', { repost: { id: '1', post: null, repostedAt: null } }),
				reply('1900000000000000105', { text: '@rebird_test @other ' }),
				reply('1900000000000000106', { authorId: '556' }),
			]);

			await service.poll();

			expect(fediverse.published).toHaveLength(0);
		});

		it('不在または鍵アカウントの返信元を除外, Proxy Actorを作成しない', async () => {
			seedPosted();
			publicTwitter.profiles.set('556', publicProfile({ id: '556', screenName: 'locked', protected: true }));
			twitter.replies.set(postId, [reply('1900000000000000101', { authorId: '556' }), reply('1900000000000000102', { authorId: '557' })]);

			await service.poll();

			expect(fediverse.published).toHaveLength(0);
			expect(repositories.proxyActors.findByTwitterUserId('556')).toBeUndefined();
			expect(repositories.proxyActors.findByTwitterUserId('557')).toBeUndefined();
		});

		it('メディアだけの返信と引用付きの返信を配送', async () => {
			seedPosted();
			const media = {
				type: 'image',
				url: 'https://pbs.twimg.com/media/a.jpg?name=large',
				mediaType: 'image/jpeg',
				width: null,
				height: null,
				description: null,
			} as const;
			twitter.replies.set(postId, [
				reply('1900000000000000101', { text: '@rebird_test', media: [media] }),
				reply('1900000000000000102', { quote: { id: postId, post: null } }),
			]);

			await service.poll();

			const proxyActor = required(repositories.proxyActors.findByTwitterUserId('555'), 'proxy actor');
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000101')).toMatchObject({ text: '', media: [media] });
			// Bridge経由の投稿の引用は元のFediverse投稿を参照
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000102')).toMatchObject({
				quoteTwitterPostId: postId,
				quoteObjectId: noteId,
			});
			expect(fediverse.published).toHaveLength(2);
		});

		it('配送済みの返信の編集後の版をUpdateとして送信', async () => {
			seedPosted();
			twitter.replies.set(postId, [reply('1900000000000000101')]);
			await service.poll();
			twitter.replies.set(postId, [reply('1900000000000000105', { initialPostId: '1900000000000000101', text: '@rebird_test edited' })]);

			await service.poll();
			await service.poll();

			expect(fediverse.published).toHaveLength(1);
			expect(fediverse.postUpdates.map(update => [update.post.twitterPostId, update.post.text])).toEqual([
				['1900000000000000101', 'edited'],
			]);
		});

		it('取得した返信一覧から消えた返信が間隔を空けてfxtwitterで再度不在の時Create配送時点のフォロワーへDeleteを配送', async () => {
			seedPosted();
			const replier = seedProxyActor(repositories, '555', 'replier');
			const bob = remoteActor('bob');
			repositories.followers.save({
				proxyActorId: replier.id,
				actorId: bob.id,
				inboxUrl: bob.inboxUrl,
				sharedInboxUrl: null,
				followActivityId: `${bob.id}#follows/1`,
			});
			twitter.replies.set(postId, [reply('1900000000000000101'), reply('1900000000000000102')]);
			await service.poll();
			repositories.followers.remove(replier.id, bob.id);
			twitter.replies.set(postId, [reply('1900000000000000101')]);
			publicTwitter.postAvailability.set('1900000000000000102', 'not_found');

			await service.poll();
			expect(fediverse.deletedPosts).toEqual([]);
			clock.advance(deletionConfirmDelay);
			await service.poll();

			const proxyActor = required(repositories.proxyActors.findByTwitterUserId('555'), 'proxy actor');
			const mirrored = required(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000102'), 'mirrored reply');
			expect(fediverse.deletedPosts).toEqual([
				{
					proxyActorId: proxyActor.id,
					mirroredPostId: mirrored.id,
					twitterPostId: '1900000000000000102',
					delivery: { addressees: [], targets: [{ actorId: bob.id, inboxUrl: bob.inboxUrl, sharedInboxUrl: null }] },
				},
			]);
			expect(publicTwitter.postChecks).toEqual(['1900000000000000102', '1900000000000000102']);
		});

		it('返信が1件も取得できない時反映済みの全返信をfxtwitterで確認', async () => {
			seedPosted();
			twitter.replies.set(postId, [reply('1900000000000000101'), reply('1900000000000000102')]);
			await service.poll();
			twitter.replies.set(postId, []);

			await service.poll();

			expect(publicTwitter.postChecks.toSorted()).toEqual(['1900000000000000101', '1900000000000000102']);
			expect(fediverse.deletedPosts).toEqual([]);
		});

		it('配送の登録に失敗した返信をpendingのまま保持', async () => {
			seedPosted();
			twitter.replies.set(postId, [reply('1900000000000000101')]);
			fediverse.publishError = new Error('queue down');

			await service.poll();

			const proxyActor = required(repositories.proxyActors.findByTwitterUserId('555'), 'proxy actor');
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000101')?.status).toBe('pending');
		});
	});

	describe('likes', () => {
		it('いいねしたアカウントのProxy ActorからLikeを1回だけ送信', async () => {
			const posted = seedPosted();
			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);

			await service.poll();
			await service.poll();

			const proxyActor = required(repositories.proxyActors.findByTwitterUserId('555'), 'proxy actor');
			expect(fediverse.likes).toEqual([
				{
					proxyActorId: proxyActor.id,
					like: expect.objectContaining({
						twitterActionId: posted.id,
						targetObjectId: noteId,
						targetActorId: alice.id,
						targetInboxUrl: alice.inboxUrl,
						status: 'pending',
					}),
				},
			]);
			expect(repositories.mirroredLikes.listPending()).toEqual([]);
		});

		it('本人, 鍵アカウント, Fediverse発のいいねを除外', async () => {
			seedPosted();
			seedUser(repositories, 'user-2');
			const like = required(
				repositories.twitterActions.start(
					{
						userId: 'user-2',
						kind: 'like',
						twitterUserId: '555',
						fediverseObjectId: 'https://other.example/likes/1',
						targetTwitterPostId: postId,
						text: null,
					},
					clock.now(),
				) ?? undefined,
				'like action',
			);
			repositories.twitterActions.markSucceeded(like.id, {}, clock.now());
			twitter.likers.set(postId, [
				{ id: ownTwitterId, screenName: 'rebird_test', protected: false },
				{ id: '556', screenName: 'locked', protected: true },
				{ id: '555', screenName: 'replier', protected: false },
			]);

			await service.poll();

			expect(fediverse.likes).toEqual([]);
		});

		it('いいね一覧から消えたアカウントのLikeのUndoを1回だけ送信, 再びいいねした時新しいLikeを送信', async () => {
			seedPosted();
			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);
			await service.poll();
			const delivered = required(fediverse.likes[0], 'delivered like');

			twitter.likers.set(postId, []);
			await service.poll();
			await service.poll();

			expect(fediverse.undoneLikes).toEqual([
				{ proxyActorId: delivered.proxyActorId, like: expect.objectContaining({ id: delivered.like.id }) },
			]);

			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);
			await service.poll();

			expect(fediverse.likes).toHaveLength(2);
			expect(fediverse.likes[1]?.like.id).not.toBe(delivered.like.id);
			expect(fediverse.undoneLikes).toHaveLength(1);
		});

		it('いいね一覧を最終ページまで取得できなかった時取り消しを判定しない', async () => {
			seedPosted();
			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);
			await service.poll();
			twitter.likers.set(postId, []);
			twitter.incompleteLikers.add(postId);

			await service.poll();

			expect(fediverse.undoneLikes).toEqual([]);
		});

		it('screen nameを取得できないユーザーもユーザーIDで照合, 取り消しと判定しない', async () => {
			seedPosted();
			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);
			await service.poll();
			twitter.likers.set(postId, []);
			twitter.hiddenLikerIds.set(postId, ['555']);

			await service.poll();

			expect(fediverse.undoneLikes).toEqual([]);
		});

		it('Like未配送のいいねが取り消された時LikeとUndoをどちらも送信しない', async () => {
			seedPosted();
			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);
			fediverse.likeError = new Error('queue down');
			await service.poll();
			twitter.likers.set(postId, []);
			await service.poll();
			fediverse.likeError = undefined;

			await service.poll();

			expect(fediverse.likes).toEqual([]);
			expect(fediverse.undoneLikes).toEqual([]);
		});

		it('Undoの配送登録に失敗した時次回確認で再送', async () => {
			seedPosted();
			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);
			await service.poll();
			twitter.likers.set(postId, []);
			fediverse.undoLikeError = new Error('queue down');
			await service.poll();
			expect(repositories.mirroredLikes.listPendingUndos()).toHaveLength(1);

			fediverse.undoLikeError = undefined;
			await service.poll();

			expect(fediverse.undoneLikes).toHaveLength(1);
			expect(repositories.mirroredLikes.listPendingUndos()).toEqual([]);
		});

		it('pending状態のLikeを次回確認で再送', async () => {
			seedPosted();
			twitter.likers.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);
			fediverse.likeError = new Error('queue down');
			await service.poll();
			expect(repositories.mirroredLikes.listPending()).toHaveLength(1);

			fediverse.likeError = undefined;
			await service.poll();

			expect(fediverse.likes).toHaveLength(1);
			expect(repositories.mirroredLikes.listPending()).toEqual([]);
		});
	});

	describe('edited posts and referenced replies', () => {
		const seedEdit = (fromPostId: string, toPostId: string) => {
			const edit = required(
				repositories.twitterActions.start(
					{
						userId: 'user-1',
						kind: 'edit',
						twitterUserId: ownTwitterId,
						fediverseObjectId: `${noteId}#updates/${toPostId}`,
						targetTwitterPostId: fromPostId,
						text: 'edited',
					},
					clock.now(),
				) ?? undefined,
				'edit action',
			);
			repositories.twitterActions.markSucceeded(edit.id, { resultTwitterPostId: toPostId }, clock.now());
		};

		it('編集済みの投稿は最新版で反応を取得, 編集前の版への返信も収集', async () => {
			seedPosted();
			seedEdit(postId, '1900000000000000150');
			twitter.replies.set(postId, [reply('1900000000000000101')]);
			twitter.replies.set('1900000000000000150', [reply('1900000000000000151')]);

			await service.poll();

			expect(twitter.engagementCalls.map(call => call.postId)).toEqual(['1900000000000000150']);
			expect(fediverse.published.map(post => post.twitterPostId).toSorted()).toEqual(['1900000000000000101', '1900000000000000151']);
		});

		it('引用先として先に作成された返信を同じNoteのまま返信として配送', async () => {
			seedPosted();
			const replier = seedProxyActor(repositories, '555', 'replier');
			repositories.mirroredPosts.saveReferenced(
				{ proxyActorId: replier.id, twitterPostId: '1900000000000000101', text: 'nice post', publishedAt: clock.now() },
				clock.now(),
			);
			twitter.replies.set(postId, [reply('1900000000000000101')]);

			await service.poll();

			expect(repositories.mirroredPosts.find(replier.id, '1900000000000000101')).toMatchObject({
				status: 'delivered',
				replyToObjectId: noteId,
				replyToActorId: alice.id,
			});
			expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000101']);
		});
	});

	describe('reposts', () => {
		it('送信中のFediverseからのリポストと同じリポストを配送せず記録もしない', async () => {
			seedPosted();
			seedUser(repositories, 'user-2');
			repositories.twitterActions.start(
				{
					userId: 'user-2',
					kind: 'repost',
					twitterUserId: '555',
					fediverseObjectId: 'https://other.example/announces/1',
					targetTwitterPostId: postId,
					text: null,
				},
				clock.now(),
			);
			twitter.reposters.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);

			await service.poll();

			expect(fediverse.reposts).toEqual([]);
			expect(repositories.mirroredReposts.listPending()).toEqual([]);
		});

		it('投稿者がProxy Actorのフォロワーの時は個別の通知先を設定しない', async () => {
			seedPosted();
			const replier = seedProxyActor(repositories, '555', 'replier');
			repositories.followers.save({
				proxyActorId: replier.id,
				actorId: alice.id,
				inboxUrl: alice.inboxUrl,
				sharedInboxUrl: null,
				followActivityId: `${alice.id}#follows/1`,
			});
			twitter.reposters.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);

			await service.poll();

			expect(fediverse.reposts[0]?.repost).toMatchObject({ notifyActorId: null, notifyInboxUrl: null });
		});

		it('リポストしたアカウントのProxy Actorから元のFediverse投稿のAnnounceを1回だけ送信, 投稿者へ通知', async () => {
			seedPosted();
			twitter.reposters.set(postId, [{ id: '555', screenName: 'replier', protected: false }]);

			await service.poll();
			await service.poll();

			const proxyActor = required(repositories.proxyActors.findByTwitterUserId('555'), 'proxy actor');
			expect(fediverse.reposts).toEqual([
				{
					proxyActorId: proxyActor.id,
					repost: expect.objectContaining({
						twitterPostId: postId,
						objectId: noteId,
						audience: 'public',
						notifyActorId: alice.id,
						notifyInboxUrl: alice.inboxUrl,
					}),
					recipients: undefined,
				},
			]);
			expect(repositories.mirroredReposts.listPending()).toEqual([]);
		});

		it('本人, 鍵アカウント, Fediverse発のリポストを除外', async () => {
			seedPosted();
			seedUser(repositories, 'user-2');
			const repost = required(
				repositories.twitterActions.start(
					{
						userId: 'user-2',
						kind: 'repost',
						twitterUserId: '555',
						fediverseObjectId: 'https://other.example/announces/1',
						targetTwitterPostId: postId,
						text: null,
					},
					clock.now(),
				) ?? undefined,
				'repost action',
			);
			repositories.twitterActions.markSucceeded(repost.id, {}, clock.now());
			twitter.reposters.set(postId, [
				{ id: ownTwitterId, screenName: 'rebird_test', protected: false },
				{ id: '556', screenName: 'locked', protected: true },
				{ id: '555', screenName: 'replier', protected: false },
			]);

			await service.poll();

			expect(fediverse.reposts).toEqual([]);
		});
	});

	describe('targets', () => {
		it('48時間以内の投稿だけを対象として取得, アカウント失効後は取得を停止', async () => {
			seedPosted('1900000000000000100', 'https://social.example/notes/old');
			clock.advance(engagementWindow);
			clock.advance({ seconds: 1 });
			seedPosted('1900000000000000200', 'https://social.example/notes/new');

			await service.poll();
			expect(twitter.engagementCalls.map(call => call.postId)).toEqual(['1900000000000000200']);

			repositories.twitterAccounts.markExpired('twitter-user-1', 'expired', clock.now());
			await service.poll();
			expect(twitter.engagementCalls).toHaveLength(1);
		});

		it('Fediverseアカウントの再紐付け前に送信された投稿を対象から除外', async () => {
			seedPosted();
			repositories.fediverseAccounts.update('fediverse-user-1', { verifiedAt: clock.now().add({ minutes: 1 }) });

			await service.poll();

			expect(twitter.engagementCalls).toEqual([]);
		});

		it('セッションエラーを検出した時Twitterアカウントをexpiredへ更新, 残りの投稿の確認を停止', async () => {
			seedPosted('1900000000000000100', 'https://social.example/notes/1');
			seedPosted('1900000000000000200', 'https://social.example/notes/2');
			twitter.errors.set('twitter-user-1', new TwitterClientError('session_expired', 'signed out'));

			await service.poll();

			expect(twitter.engagementCalls).toHaveLength(1);
			expect(repositories.twitterAccounts.findByUserId('user-1')?.status).toBe('expired');
		});

		it('送信停止中のレート制限を検出した時Twitterアカウントを有効のまま維持, 残りの投稿の確認を次回へ延期', async () => {
			seedPosted('1900000000000000100', 'https://social.example/notes/1');
			seedPosted('1900000000000000200', 'https://social.example/notes/2');
			twitter.errors.set(
				'twitter-user-1',
				new TwitterClientError('rate_limited', 'limited', { resetAt: clock.now().add({ minutes: 15 }) }),
			);

			await service.poll();

			expect(twitter.engagementCalls).toHaveLength(1);
			expect(repositories.twitterAccounts.findByUserId('user-1')?.status).toBe('active');

			twitter.errors.delete('twitter-user-1');
			await service.poll();
			expect(twitter.engagementCalls).toHaveLength(3);
		});

		it('送信停止のないレート制限では同じアカウントの残りの投稿を確認', async () => {
			seedPosted('1900000000000000100', 'https://social.example/notes/1');
			seedPosted('1900000000000000200', 'https://social.example/notes/2');
			twitter.errors.set('twitter-user-1', new TwitterClientError('rate_limited', 'limited'));

			await service.poll();

			expect(twitter.engagementCalls).toHaveLength(2);
		});

		it('同期間隔内は再確認せず間隔経過後に再確認を実行', async () => {
			seedPosted();

			await service.pollIfDue();
			await service.pollIfDue();
			clock.advance(engagementInterval);
			await service.pollIfDue();

			expect(twitter.engagementCalls).toHaveLength(2);
		});
	});
});
