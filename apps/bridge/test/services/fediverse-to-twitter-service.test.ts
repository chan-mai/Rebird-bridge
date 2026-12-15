import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { FediverseToTwitterService } from '../../src/services/fediverse-to-twitter-service.ts';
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
import { FakeTwitter } from '../support/fakes.ts';

import type { IncomingNote } from '../../src/entities/fediverse-note.ts';
import type { ProxyActor } from '../../src/entities/proxy-actor.ts';
import type { TwitterAccount } from '../../src/entities/twitter-account.ts';
import type { TestRepositories } from '../support/database.ts';

const alice = remoteActor('alice');
const mirroredPostId = '1900000000000000001';

describe('FediverseToTwitterService', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let clock: ReturnType<typeof createClock>;
	let service: FediverseToTwitterService;
	let proxyActor: ProxyActor;
	let twitterAccount: TwitterAccount;

	beforeEach(() => {
		repositories = createTestRepositories();
		twitter = new FakeTwitter();
		clock = createClock();
		service = new FediverseToTwitterService({ ...repositories, twitter, now: clock.now });
		seedUser(repositories, 'user-1');
		seedVerifiedFediverseAccount(repositories, 'user-1', alice);
		twitterAccount = seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'alice' });
		proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
		repositories.mirroredPosts.startAndAdvanceCursor(
			{ proxyActorId: proxyActor.id, twitterPostId: mirroredPostId, text: 'mirrored', publishedAt: clock.now(), audience: 'public' },
			[],
			clock.now(),
		);
	});

	afterEach(() => repositories.close());

	const note = (overrides: Partial<IncomingNote> = {}): IncomingNote => ({
		objectId: 'https://social.example/notes/1',
		actorId: alice.id,
		text: 'hello',
		isPublic: true,
		isReply: false,
		replyTarget: null,
		isQuote: false,
		hasAttachments: false,
		hasExternalMentions: false,
		publishedAt: clock.now(),
		...overrides,
	});
	const reply = (overrides: Partial<IncomingNote> = {}) =>
		note({ isReply: true, replyTarget: { proxyActorId: proxyActor.id, twitterPostId: mirroredPostId }, ...overrides });
	const enableForwarding = (startedAt: Temporal.Instant) =>
		repositories.fediverseAccounts.update(`fediverse-user-1`, { forwardPosts: true, forwardStartedAt: startedAt });
	const reaction = (activityId: string) => ({
		activityId,
		actorId: alice.id,
		target: { proxyActorId: proxyActor.id, twitterPostId: mirroredPostId },
	});

	describe('handleNote', () => {
		it('転送投稿への返信を転送設定に関係なくTwitterへ送信', async () => {
			const result = await service.handleNote(reply());

			expect(result).toMatchObject({
				outcome: 'recorded',
				action: { kind: 'reply', status: 'succeeded', targetTwitterPostId: mirroredPostId },
			});
			expect(twitter.createdPosts).toEqual([
				{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, text: 'hello', inReplyToPostId: mirroredPostId },
			]);
			const action = result.outcome === 'recorded' ? result.action : undefined;
			expect(action?.resultTwitterPostId).toMatch(/^\d+$/);
		});

		it('未知の対象, 非公開投稿, 外部メンション付きの返信を無視', async () => {
			expect(await service.handleNote(reply({ replyTarget: { proxyActorId: proxyActor.id, twitterPostId: '1' } }))).toEqual({
				outcome: 'ignored',
				reason: 'unknown_target',
			});
			expect(await service.handleNote(reply({ isPublic: false }))).toEqual({ outcome: 'ignored', reason: 'not_public' });
			expect(await service.handleNote(reply({ hasExternalMentions: true }))).toEqual({ outcome: 'ignored', reason: 'mentions' });
			expect(twitter.createdPosts).toHaveLength(0);
		});

		it('通常投稿は転送が有効な状態でだけTwitterへ転送', async () => {
			expect(await service.handleNote(note())).toEqual({ outcome: 'ignored', reason: 'forwarding_disabled' });

			enableForwarding(clock.now());
			const result = await service.handleNote(note());

			expect(result).toMatchObject({ outcome: 'recorded', action: { kind: 'post', status: 'succeeded', targetTwitterPostId: null } });
			expect(twitter.createdPosts).toEqual([expect.objectContaining({ text: 'hello', inReplyToPostId: null })]);
		});

		it('転送開始前の投稿, 公開日時不明の投稿, 他投稿への返信を転送対象外として無視', async () => {
			enableForwarding(clock.now());

			expect(await service.handleNote(note({ publishedAt: clock.now().subtract({ seconds: 1 }) }))).toEqual({
				outcome: 'ignored',
				reason: 'published_before_forwarding',
			});
			expect(await service.handleNote(note({ publishedAt: null }))).toEqual({ outcome: 'ignored', reason: 'published_before_forwarding' });
			expect(await service.handleNote(note({ isReply: true }))).toEqual({ outcome: 'ignored', reason: 'reply' });
			expect(twitter.createdPosts).toHaveLength(0);
		});

		it('未紐付けActorと有効なTwitterアカウントがない利用者の投稿を無視', async () => {
			expect(await service.handleNote(reply({ actorId: 'https://social.example/users/mallory' }))).toEqual({
				outcome: 'ignored',
				reason: 'not_linked',
			});

			repositories.twitterAccounts.markExpired(twitterAccount.id, 'x', clock.now());
			expect(await service.handleNote(reply())).toEqual({ outcome: 'ignored', reason: 'twitter_not_signed_in' });
			expect(twitter.createdPosts).toHaveLength(0);
		});

		it('再配送されたNoteを重複送信せず1回だけ投稿', async () => {
			await service.handleNote(reply());

			expect(await service.handleNote(reply())).toEqual({ outcome: 'duplicate' });
			expect(twitter.createdPosts).toHaveLength(1);
		});

		it('結果不明エラーを受信した時unknownとして記録, 再配送で再試行しない', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('outcome_unknown', 'timeout'));

			const result = await service.handleNote(reply());
			twitter.errors.clear();
			const redelivered = await service.handleNote(reply());

			expect(result).toMatchObject({ outcome: 'recorded', action: { status: 'unknown', error: 'outcome_unknown: timeout' } });
			expect(redelivered).toEqual({ outcome: 'duplicate' });
			expect(twitter.createdPosts).toHaveLength(1);
		});

		it('TwitterClientError以外の例外をunknownとして記録', async () => {
			twitter.errors.set(twitterAccount.id, new Error('socket closed'));

			expect(await service.handleNote(reply())).toMatchObject({
				outcome: 'recorded',
				action: { status: 'unknown', error: 'socket closed' },
			});
		});

		it('Twitterから拒否された時failedとして記録, アカウントは有効のまま維持', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('rejected', 'duplicate'));

			expect(await service.handleNote(reply())).toMatchObject({
				outcome: 'recorded',
				action: { status: 'failed', error: 'rejected: duplicate' },
			});
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('active');
		});

		it('セッションエラーが発生した時Twitterアカウントをexpiredへ更新', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('account_mismatch', 'another account'));

			expect(await service.handleNote(reply())).toMatchObject({ outcome: 'recorded', action: { status: 'failed' } });
			expect(repositories.twitterAccounts.findById(twitterAccount.id)).toMatchObject({ status: 'expired', lastError: 'another account' });
		});

		it('別アカウントから投稿された時failedを記録, Twitterアカウントをexpiredへ更新', async () => {
			twitter.createdAuthorId = '999';

			const result = await service.handleNote(reply());

			expect(result).toMatchObject({
				outcome: 'recorded',
				action: { status: 'failed', error: 'Posted as an unexpected account; sign in again' },
			});
			expect(result.outcome === 'recorded' ? result.action.resultTwitterPostId : null).toMatch(/^\d+$/);
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('expired');
		});
	});

	describe('reply deletion', () => {
		const replyId = 'https://social.example/notes/1';
		const sendReply = async () => {
			const result = await service.handleNote(reply());
			if (result.outcome !== 'recorded') throw new Error('Reply was not recorded');
			return result.action;
		};

		it('送信済みの返信をTwitterで1回だけ削除, 状態をundoneへ更新', async () => {
			const sent = await sendReply();

			await service.handleDelete(replyId, alice.id);
			await service.handleDelete(replyId, alice.id);

			expect(twitter.deletedPosts).toEqual([
				{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: sent.resultTwitterPostId },
			]);
			expect(repositories.twitterActions.findById(sent.id)).toMatchObject({
				status: 'undone',
				error: null,
				deleteRequestedAt: clock.now(),
			});
		});

		it('送信中にDeleteを受信した時送信完了後にTwitterの返信を削除', async () => {
			twitter.onCreatePost = () => service.handleDelete(replyId, alice.id);

			const sent = await sendReply();

			expect(twitter.deletedPosts.map(call => call.postId)).toEqual([sent.resultTwitterPostId]);
			expect(sent.status).toBe('undone');
		});

		it('別人からのDelete, 通常投稿のDelete, 未知ObjectのDeleteを無視', async () => {
			const sent = await sendReply();
			enableForwarding(clock.now().subtract({ minutes: 1 }));
			await service.handleNote(note({ objectId: 'https://social.example/notes/2' }));

			await service.handleDelete(replyId, remoteActor('mallory').id);
			await service.handleDelete('https://social.example/notes/2', alice.id);
			await service.handleDelete('https://social.example/notes/3', alice.id);

			expect(twitter.deletedPosts).toHaveLength(0);
			expect(repositories.twitterActions.findById(sent.id)?.status).toBe('succeeded');
		});

		it('結果不明と失敗の返信に対するDeleteではTwitterの削除を実行しない', async () => {
			twitter.errors.set(twitterAccount.id, new TwitterClientError('outcome_unknown', 'timeout'));
			await sendReply();
			twitter.errors.set(twitterAccount.id, new TwitterClientError('rejected', 'duplicate'));
			await service.handleNote(reply({ objectId: 'https://social.example/notes/2' }));
			twitter.errors.clear();

			await service.handleDelete(replyId, alice.id);
			await service.handleDelete('https://social.example/notes/2', alice.id);

			expect(twitter.deletedPosts).toHaveLength(0);
		});

		it('返信の削除が失敗した時エラーを記録, 状態をsucceededのまま維持', async () => {
			const sent = await sendReply();
			twitter.errors.set(twitterAccount.id, new TwitterClientError('session_expired', 'signed out'));

			await service.handleDelete(replyId, alice.id);

			expect(repositories.twitterActions.findById(sent.id)).toMatchObject({
				status: 'succeeded',
				error: 'Could not delete the reply: session_expired: signed out',
			});
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('expired');
		});

		it('送信元のTwitterアカウントが未ログインの時削除を実行せずエラーを記録', async () => {
			const sent = await sendReply();
			repositories.twitterAccounts.markExpired(twitterAccount.id, 'expired', clock.now());

			await service.handleDelete(replyId, alice.id);

			expect(twitter.deletedPosts).toHaveLength(0);
			expect(repositories.twitterActions.findById(sent.id)?.error).toBe(
				'Could not delete the reply: the Twitter account that sent it is not signed in',
			);
		});
	});

	describe('reactions', () => {
		it('転送投稿へのリアクションをTwitterのいいねとして送信', async () => {
			const result = await service.handleReaction(reaction('https://social.example/likes/1'));

			expect(result).toMatchObject({
				outcome: 'recorded',
				action: { kind: 'like', status: 'succeeded', targetTwitterPostId: mirroredPostId },
			});
			expect(twitter.favorites).toEqual([{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: mirroredPostId }]);
		});

		it('未知の投稿へのリアクションを無視', async () => {
			const unknown = { ...reaction('https://social.example/likes/1'), target: { proxyActorId: proxyActor.id, twitterPostId: '1' } };

			expect(await service.handleReaction(unknown)).toEqual({ outcome: 'ignored', reason: 'unknown_target' });
			expect(twitter.favorites).toHaveLength(0);
		});

		it('同一投稿への別リアクションではAPIを呼び出さず成功を記録, 再配送を重複扱い', async () => {
			await service.handleReaction(reaction('https://social.example/likes/1'));

			const second = await service.handleReaction(reaction('https://social.example/reacts/2'));
			const redelivered = await service.handleReaction(reaction('https://social.example/reacts/2'));

			expect(second).toMatchObject({ outcome: 'recorded', action: { status: 'succeeded' } });
			expect(redelivered).toEqual({ outcome: 'duplicate' });
			expect(twitter.favorites).toHaveLength(1);
		});

		it('同一投稿のリアクションが残っている間は維持, 最後の1つを取り消した時Twitterのいいねを解除', async () => {
			await service.handleReaction(reaction('https://social.example/likes/1'));
			await service.handleReaction(reaction('https://social.example/reacts/2'));

			await service.handleUndoReaction('https://social.example/likes/1', alice.id);
			expect(twitter.unfavorites).toHaveLength(0);
			expect(repositories.twitterActions.findByFediverseObjectId('https://social.example/likes/1')?.status).toBe('undone');

			await service.handleUndoReaction('https://social.example/reacts/2', alice.id);
			expect(twitter.unfavorites).toEqual([{ session: { accountId: twitterAccount.id, twitterUserId: '1' }, postId: mirroredPostId }]);
		});

		it('別のActorからのリアクション取り消しを無視', async () => {
			seedUser(repositories, 'user-2');
			const bob = remoteActor('bob');
			seedVerifiedFediverseAccount(repositories, 'user-2', bob);
			seedTwitterAccount(repositories, 'user-2', { twitterUserId: '2', screenName: 'bob' });
			await service.handleReaction(reaction('https://social.example/likes/1'));

			await service.handleUndoReaction('https://social.example/likes/1', bob.id);

			expect(twitter.unfavorites).toHaveLength(0);
			expect(repositories.twitterActions.findByFediverseObjectId('https://social.example/likes/1')?.status).toBe('succeeded');
		});

		it('いいね解除がセッション切れで失敗した時undoneとエラーを記録, アカウントをexpiredへ更新', async () => {
			await service.handleReaction(reaction('https://social.example/likes/1'));
			twitter.errors.set(twitterAccount.id, new TwitterClientError('session_expired', 'signed out'));

			await service.handleUndoReaction('https://social.example/likes/1', alice.id);

			expect(repositories.twitterActions.findByFediverseObjectId('https://social.example/likes/1')).toMatchObject({
				status: 'undone',
				error: 'Could not remove the like: session_expired: signed out',
			});
			expect(repositories.twitterAccounts.findById(twitterAccount.id)?.status).toBe('expired');
		});
	});

	it('復旧処理で処理中の操作をunknownへ更新', () => {
		const action = required(
			repositories.twitterActions.start(
				{
					userId: 'user-1',
					kind: 'post',
					twitterUserId: '1',
					fediverseObjectId: 'https://social.example/notes/9',
					targetTwitterPostId: null,
					text: 'x',
				},
				clock.now(),
			) ?? undefined,
			'twitter action',
		);

		expect(service.recoverInterrupted()).toBe(1);
		expect(repositories.twitterActions.findById(action.id)).toMatchObject({
			status: 'unknown',
			error: 'Interrupted while sending to Twitter',
		});
		expect(service.recoverInterrupted()).toBe(0);
	});
});
