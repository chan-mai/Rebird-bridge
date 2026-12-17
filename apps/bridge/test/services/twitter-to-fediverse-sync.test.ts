import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { MirroredPostDeletionService } from '../../src/services/mirrored-post-deletion-service.ts';
import { ProxyActorService } from '../../src/services/proxy-actor-service.ts';
import { ReferencedPostService } from '../../src/services/referenced-post-service.ts';
import { TwitterToFediverseService } from '../../src/services/twitter-to-fediverse-service.ts';
import { createClock } from '../support/clock.ts';
import {
	createTestRepositories,
	remoteActor,
	required,
	seedProxyActor,
	seedSubscription,
	seedTwitterAccount,
	seedUser,
	seedVerifiedFediverseAccount,
} from '../support/database.ts';
import { FakeFediverse, FakePublicTwitter, FakeTwitter, publicProfile, twitterPost } from '../support/fakes.ts';

import type { MirroredMedia } from '../../src/entities/mirrored-post.ts';
import type { ProxyActor } from '../../src/entities/proxy-actor.ts';
import type { TwitterPost } from '../../src/entities/twitter-post.ts';
import type { TestRepositories } from '../support/database.ts';

const targetUserId = '1234567890';
const otherUserId = '777';
const objectId = (proxyActorId: string, twitterPostId: string) => `https://bridge.example/actors/${proxyActorId}/posts/${twitterPostId}`;
const image: MirroredMedia = {
	type: 'image',
	url: 'https://pbs.twimg.com/media/a.jpg?name=large',
	mediaType: 'image/jpeg',
	width: 10,
	height: 20,
	description: 'cat',
};

describe('TwitterToFediverseService media, quotes, reposts and edits', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let publicTwitter: FakePublicTwitter;
	let fediverse: FakeFediverse;
	let clock: ReturnType<typeof createClock>;
	let service: TwitterToFediverseService;
	let proxyActor: ProxyActor;

	beforeEach(() => {
		repositories = createTestRepositories();
		twitter = new FakeTwitter();
		publicTwitter = new FakePublicTwitter();
		publicTwitter.profiles.set(targetUserId, publicProfile({ id: targetUserId, screenName: 'rebird_test' }));
		publicTwitter.profiles.set(otherUserId, publicProfile({ id: otherUserId, screenName: 'someone' }));
		fediverse = new FakeFediverse();
		clock = createClock();
		const proxyActorLookup = new ProxyActorService({ ...repositories, publicTwitter, now: clock.now });
		const references = new ReferencedPostService({ ...repositories, proxyActorLookup, fediverse, now: clock.now });
		const deletions = new MirroredPostDeletionService({ ...repositories, publicTwitter, fediverse, now: clock.now });
		service = new TwitterToFediverseService({ ...repositories, references, twitter, publicTwitter, fediverse, deletions, now: clock.now });
		seedUser(repositories, 'user-1');
		seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'alice' });
		proxyActor = seedProxyActor(repositories, targetUserId, 'rebird_test');
		seedSubscription(repositories, 'user-1', proxyActor.id, clock.now());
	});

	afterEach(() => repositories.close());

	const setPublicPosts = (...posts: TwitterPost[]) => publicTwitter.posts.set(targetUserId, posts);
	const otherProxyActor = () => required(repositories.proxyActors.findByTwitterUserId(otherUserId), 'other proxy actor');
	const makeProtected = () => {
		publicTwitter.profiles.set(targetUserId, publicProfile({ id: targetUserId, screenName: 'rebird_test', protected: true }));
		const alice = remoteActor('alice');
		seedVerifiedFediverseAccount(repositories, 'user-1', alice);
		repositories.followers.save({
			proxyActorId: proxyActor.id,
			actorId: alice.id,
			inboxUrl: alice.inboxUrl,
			sharedInboxUrl: null,
			followActivityId: `${alice.id}#follows/1`,
		});
		return alice;
	};

	describe('メディアと引用', () => {
		it('メディアとセンシティブ指定のみの投稿を配送', async () => {
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: '', media: [image], sensitive: true }));

			expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 1 });
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')).toMatchObject({
				text: '',
				media: [image],
				sensitive: true,
				status: 'delivered',
			});
		});

		it('未取得の公開アカウントの投稿の引用はProxy Actorと引用先の投稿を作成, 引用先はCreateを送信しない', async () => {
			const quoted = twitterPost({ id: '1800000000000000001', authorId: otherUserId, text: 'original', media: [image] });
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'look', quote: { id: quoted.id, post: quoted } }));

			await service.pollProxyActor(proxyActor.id);

			const other = otherProxyActor();
			expect(repositories.mirroredPosts.find(other.id, quoted.id)).toMatchObject({
				status: 'referenced',
				text: 'original',
				media: [image],
			});
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')).toMatchObject({
				quoteTwitterPostId: quoted.id,
				quoteObjectId: objectId(other.id, quoted.id),
			});
			expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001']);
		});

		it('Fediverseから転送して編集した投稿の最新版の引用は元のFediverse投稿を参照', async () => {
			const start = (kind: 'post' | 'edit', objectId: string, target: string | null, result: string) => {
				const action = required(
					repositories.twitterActions.start(
						{ userId: 'user-1', kind, twitterUserId: '1', fediverseObjectId: objectId, targetTwitterPostId: target, text: 'x' },
						clock.now(),
					) ?? undefined,
					'action',
				);
				repositories.twitterActions.markSucceeded(action.id, { resultTwitterPostId: result }, clock.now());
			};
			start('post', 'https://social.example/notes/9', null, '1800000000000000009');
			start('edit', 'https://social.example/notes/9#updates/1', '1800000000000000009', '1800000000000000019');
			const quoted = twitterPost({ id: '1800000000000000019', authorId: '1', text: 'edited' });
			setPublicPosts(twitterPost({ id: '1900000000000000001', quote: { id: quoted.id, post: quoted } }));

			await service.pollProxyActor(proxyActor.id);

			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')?.quoteObjectId).toBe('https://social.example/notes/9');
			expect(repositories.mirroredPosts.findByTwitterPostId(quoted.id)).toBeUndefined();
		});

		it('配送済みの投稿とFediverseから転送した投稿の引用は既存のObjectを参照', async () => {
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'first' }));
			await service.pollProxyActor(proxyActor.id);
			const action = required(
				repositories.twitterActions.start(
					{
						userId: 'user-1',
						kind: 'post',
						twitterUserId: '1',
						fediverseObjectId: 'https://social.example/notes/9',
						targetTwitterPostId: null,
						text: 'from fediverse',
					},
					clock.now(),
				) ?? undefined,
				'action',
			);
			repositories.twitterActions.markSucceeded(action.id, { resultTwitterPostId: '1800000000000000009' }, clock.now());
			setPublicPosts(
				twitterPost({ id: '1900000000000000002', quote: { id: '1900000000000000001', post: null } }),
				twitterPost({ id: '1900000000000000003', quote: { id: '1800000000000000009', post: null } }),
				twitterPost({ id: '1900000000000000004', quote: { id: '1800000000000000010', post: null } }),
			);

			await service.pollProxyActor(proxyActor.id);

			const quoteOf = (id: string) => repositories.mirroredPosts.find(proxyActor.id, id)?.quoteObjectId;
			expect(quoteOf('1900000000000000002')).toBe(objectId(proxyActor.id, '1900000000000000001'));
			expect(quoteOf('1900000000000000003')).toBe('https://social.example/notes/9');
			// 取得不可の引用先はURLのみ
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000004')).toMatchObject({
				quoteTwitterPostId: '1800000000000000010',
				quoteObjectId: null,
			});
		});

		it('引用先として作成済みの投稿は投稿者の取得時にCreateを送信', async () => {
			const otherActor = otherProxyActor;
			const quoted = twitterPost({ id: '1900000000000000001', authorId: otherUserId, text: 'original' });
			setPublicPosts(twitterPost({ id: '1900000000000000002', quote: { id: quoted.id, post: quoted } }));
			await service.pollProxyActor(proxyActor.id);
			seedSubscription(repositories, 'user-1', otherActor().id, clock.now().subtract({ minutes: 1 }));
			publicTwitter.posts.set(otherUserId, [quoted]);

			expect(await service.pollProxyActor(otherActor().id)).toEqual({ outcome: 'polled', published: 1 });
			expect(repositories.mirroredPosts.find(otherActor().id, quoted.id)?.status).toBe('delivered');
		});
	});

	describe('編集', () => {
		it('鍵アカウントの編集後の版はUpdateを宛先限定で送信, Note IDは初版のまま', async () => {
			const alice = makeProtected();
			twitter.posts.set(targetUserId, [twitterPost({ id: '1900000000000000001', text: 'before', authorProtected: true })]);
			await service.pollProxyActor(proxyActor.id);
			clock.advance({ minutes: 5 });
			twitter.posts.set(targetUserId, [
				twitterPost({
					id: '1900000000000000005',
					initialPostId: '1900000000000000001',
					text: 'after',
					media: [image],
					authorProtected: true,
				}),
			]);

			expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 0 });

			expect(fediverse.published).toHaveLength(1);
			expect(fediverse.postUpdates).toHaveLength(1);
			expect(fediverse.postUpdates[0]?.post).toMatchObject({
				twitterPostId: '1900000000000000001',
				latestTwitterPostId: '1900000000000000005',
				text: 'after',
				media: [image],
				editedAt: clock.now(),
			});
			expect(fediverse.postUpdates[0]?.recipients).toEqual({
				addressees: [alice.id],
				inboxes: [{ actorId: alice.id, inboxUrl: alice.inboxUrl }],
			});
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')?.status).toBe('delivered');
			expect(repositories.proxyActors.findById(proxyActor.id)?.twitterCursor).toBe('1900000000000000005');
		});

		it('公開で配送した投稿の非公開化後の編集を反映しない', async () => {
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'before' }));
			await service.pollProxyActor(proxyActor.id);
			makeProtected();
			twitter.posts.set(targetUserId, [
				twitterPost({ id: '1900000000000000005', initialPostId: '1900000000000000001', text: 'secret', authorProtected: true }),
			]);

			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.postUpdates).toEqual([]);
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')?.text).toBe('before');
		});

		it('公開アカウントは新規の投稿だけ編集履歴を照会, 照会失敗時は新規投稿として配送', async () => {
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'before' }));
			await service.pollProxyActor(proxyActor.id);
			publicTwitter.initialPostIds.set('1900000000000000005', '1900000000000000001');
			setPublicPosts(twitterPost({ id: '1900000000000000005', text: 'after' }), twitterPost({ id: '1900000000000000001', text: 'before' }));

			await service.pollProxyActor(proxyActor.id);

			expect(publicTwitter.editHistoryLookups).toEqual(['1900000000000000001', '1900000000000000005']);
			expect(fediverse.postUpdates.map(update => update.post.text)).toEqual(['after']);

			publicTwitter.editHistoryError = new Error('syndication down');
			setPublicPosts(twitterPost({ id: '1900000000000000006', text: 'new' }));
			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001', '1900000000000000006']);
		});

		const setEditedPosts = () => {
			publicTwitter.initialPostIds.set('1900000000000000005', '1900000000000000001');
			setPublicPosts(
				twitterPost({ id: '1900000000000000005', text: 'after' }),
				twitterPost({ id: '1900000000000000003', text: 'new' }),
				twitterPost({ id: '1900000000000000001', text: 'before' }),
			);
		};

		it('編集履歴の埋め込み用APIへの送信が停止中の時未照会分を保留, 取得上限を超えた新しい投稿の後も解除後に保留分を配送', async () => {
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'before' }));
			await service.pollProxyActor(proxyActor.id);
			publicTwitter.editHistoryError = new TwitterClientError('rate_limited', 'limited', { resetAt: clock.now().add({ minutes: 15 }) });
			setEditedPosts();
			await service.pollProxyActor(proxyActor.id);

			// 制限中に取得上限の20件を超える新しい投稿, 保留分は取得結果から外れる
			const later = Array.from({ length: 20 }, (_, index) => twitterPost({ id: String(1900000000000000100n + BigInt(index)) }));
			setPublicPosts(...later.toReversed());
			await service.pollProxyActor(proxyActor.id);
			expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001']);
			expect(repositories.deferredTwitterPosts.list(proxyActor.id)).toHaveLength(22);

			publicTwitter.editHistoryError = undefined;
			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.published.map(post => post.twitterPostId)).toEqual([
				'1900000000000000001',
				'1900000000000000003',
				...later.map(post => post.id),
			]);
			expect(fediverse.postUpdates.map(update => update.post.text)).toEqual(['after']);
			expect(repositories.deferredTwitterPosts.list(proxyActor.id)).toEqual([]);
		});

		it('編集履歴の埋め込み用APIへの送信が停止中の時未照会分を保留して取得位置を進め, 解除後に配送済みの初版へUpdateを送信', async () => {
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'before' }));
			await service.pollProxyActor(proxyActor.id);
			publicTwitter.editHistoryLookups.length = 0;
			publicTwitter.editHistoryErrors.set(
				'1900000000000000003',
				new TwitterClientError('rate_limited', 'limited', { resetAt: clock.now().add({ minutes: 15 }) }),
			);
			setEditedPosts();

			await service.pollProxyActor(proxyActor.id);

			expect(publicTwitter.editHistoryLookups).toEqual(['1900000000000000003']);
			expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001']);
			expect(fediverse.postUpdates).toEqual([]);
			expect(repositories.proxyActors.findById(proxyActor.id)?.twitterCursor).toBe('1900000000000000005');
			expect(repositories.deferredTwitterPosts.list(proxyActor.id).map(post => post.id)).toEqual([
				'1900000000000000003',
				'1900000000000000005',
			]);

			publicTwitter.editHistoryErrors.clear();
			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001', '1900000000000000003']);
			expect(fediverse.postUpdates.map(update => update.post.text)).toEqual(['after']);
		});

		it('最初の照会がRetry-After: 0の429で送信停止がない時残りの編集履歴を照会', async () => {
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'before' }));
			await service.pollProxyActor(proxyActor.id);
			publicTwitter.editHistoryLookups.length = 0;
			publicTwitter.editHistoryErrors.set('1900000000000000003', new TwitterClientError('rate_limited', 'limited'));
			setEditedPosts();

			await service.pollProxyActor(proxyActor.id);

			expect(publicTwitter.editHistoryLookups).toEqual(['1900000000000000003', '1900000000000000005']);
			expect(fediverse.postUpdates.map(update => update.post.text)).toEqual(['after']);
		});

		it('配送前の投稿の編集はCreateへ反映, Update送信失敗時は再開処理で再送', async () => {
			fediverse.publishError = new Error('queue down');
			setPublicPosts(twitterPost({ id: '1900000000000000001', text: 'before' }));
			await service.pollProxyActor(proxyActor.id);
			publicTwitter.initialPostIds.set('1900000000000000005', '1900000000000000001');
			setPublicPosts(twitterPost({ id: '1900000000000000005', text: 'after' }));
			await service.pollProxyActor(proxyActor.id);
			fediverse.publishError = undefined;

			await service.resumePendingDeliveries();

			expect(fediverse.published).toHaveLength(1);
			expect(fediverse.postUpdates).toHaveLength(0);
			expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')).toMatchObject({ text: 'after', status: 'delivered' });

			fediverse.publishError = new Error('queue down');
			publicTwitter.initialPostIds.set('1900000000000000007', '1900000000000000001');
			setPublicPosts(twitterPost({ id: '1900000000000000007', text: 'again' }));
			await service.pollProxyActor(proxyActor.id);
			expect(repositories.mirroredPosts.listPending().map(post => post.status)).toEqual(['update_pending']);
			fediverse.publishError = undefined;

			await service.resumePendingDeliveries();

			expect(fediverse.postUpdates.map(update => update.post.text)).toEqual(['again']);
		});

		it('Fediverseから転送した投稿のTwitter上の編集を取り込まない', async () => {
			const action = required(
				repositories.twitterActions.start(
					{
						userId: 'user-1',
						kind: 'post',
						twitterUserId: targetUserId,
						fediverseObjectId: 'https://social.example/notes/1',
						targetTwitterPostId: null,
						text: 'from fediverse',
					},
					clock.now(),
				) ?? undefined,
				'action',
			);
			repositories.twitterActions.markSucceeded(action.id, { resultTwitterPostId: '1900000000000000001' }, clock.now());
			publicTwitter.initialPostIds.set('1900000000000000005', '1900000000000000001');
			setPublicPosts(twitterPost({ id: '1900000000000000005', text: 'edited on twitter' }));

			expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 0 });
			expect(repositories.mirroredPosts.listPending()).toEqual([]);
		});
	});

	describe('リポスト', () => {
		const repostOf = (original: TwitterPost, repostedAt: Temporal.Instant | null = null) =>
			twitterPost({ id: original.id, text: '', repost: { id: original.id, post: original, repostedAt } });

		it('リポスト時刻不明時は初回取得で記録のみ, 次回以降に出現したリポストをAnnounce', async () => {
			const old = twitterPost({ id: '1800000000000000001', authorId: otherUserId, text: 'old' });
			setPublicPosts(repostOf(old));
			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.reposts).toEqual([]);

			const fresh = twitterPost({ id: '1800000000000000002', authorId: otherUserId, text: 'fresh' });
			setPublicPosts(repostOf(fresh), repostOf(old));

			expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 1 });
			const other = otherProxyActor();
			expect(fediverse.reposts).toEqual([
				expect.objectContaining({
					proxyActorId: proxyActor.id,
					repost: expect.objectContaining({ twitterPostId: fresh.id, objectId: objectId(other.id, fresh.id), audience: 'public' }),
					recipients: undefined,
				}),
			]);
			expect(repositories.mirroredPosts.find(other.id, fresh.id)?.status).toBe('referenced');

			await service.pollProxyActor(proxyActor.id);
			expect(fediverse.reposts).toHaveLength(1);
		});

		it('リポスト時刻が判明している鍵アカウントのリポストは同期開始以降のみ宛先限定でAnnounce', async () => {
			const alice = makeProtected();
			const before = twitterPost({ id: '1800000000000000001', authorId: otherUserId });
			const after = twitterPost({ id: '1800000000000000002', authorId: otherUserId });
			twitter.posts.set(targetUserId, [
				twitterPost({
					id: '1900000000000000003',
					authorProtected: true,
					text: '',
					repost: { id: after.id, post: after, repostedAt: clock.now() },
				}),
				twitterPost({
					id: '1900000000000000002',
					authorProtected: true,
					text: '',
					repost: { id: before.id, post: before, repostedAt: clock.now().subtract({ minutes: 1 }) },
				}),
				twitterPost({ id: '1900000000000000001', authorProtected: true }),
			]);

			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.reposts.map(repost => repost.repost.twitterPostId)).toEqual([after.id]);
			expect(fediverse.reposts[0]?.recipients).toEqual({
				addressees: [alice.id],
				inboxes: [{ actorId: alice.id, inboxUrl: alice.inboxUrl }],
			});
			// リポストは取得位置の対象外
			expect(repositories.proxyActors.findById(proxyActor.id)?.twitterCursor).toBe('1900000000000000001');
		});

		it('鍵アカウントの初回取得で新しい投稿がなくても配送対象のリポストの宛先を収集', async () => {
			const alice = makeProtected();
			const original = twitterPost({ id: '1800000000000000002', authorId: otherUserId });
			twitter.posts.set(targetUserId, [
				twitterPost({
					id: '1900000000000000003',
					authorProtected: true,
					text: '',
					repost: { id: original.id, post: original, repostedAt: clock.now() },
				}),
			]);

			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.reposts[0]?.recipients?.addressees).toEqual([alice.id]);
		});

		it('Fediverseから反映したリポストと取得できないリポスト元をAnnounceしない', async () => {
			await service.pollProxyActor(proxyActor.id);
			const action = required(
				repositories.twitterActions.start(
					{
						userId: 'user-1',
						kind: 'repost',
						twitterUserId: targetUserId,
						fediverseObjectId: 'https://social.example/announces/1',
						targetTwitterPostId: '1800000000000000001',
						text: null,
					},
					clock.now(),
				) ?? undefined,
				'action',
			);
			repositories.twitterActions.markSucceeded(action.id, {}, clock.now());
			const reflected = twitterPost({ id: '1800000000000000001', authorId: otherUserId });
			const locked = twitterPost({ id: '1800000000000000002', authorId: otherUserId, authorProtected: true });
			setPublicPosts(repostOf(reflected), repostOf(locked));

			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.reposts).toEqual([]);
			expect(repositories.mirroredReposts.exists(proxyActor.id, reflected.id)).toBe(true);
		});

		it('元投稿IDが不明なリポストを配送せず通常の投稿としても扱わない', async () => {
			makeProtected();
			twitter.posts.set(targetUserId, [
				twitterPost({
					id: '1900000000000000002',
					authorProtected: true,
					text: 'RT @gone: deleted',
					repost: { id: null, post: null, repostedAt: clock.now() },
				}),
				twitterPost({ id: '1900000000000000001', authorProtected: true }),
			]);

			await service.pollProxyActor(proxyActor.id);

			expect(fediverse.reposts).toEqual([]);
			expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001']);
		});

		it('Announce送信失敗時は再開処理で再送', async () => {
			await service.pollProxyActor(proxyActor.id);
			fediverse.publishError = new Error('queue down');
			setPublicPosts(repostOf(twitterPost({ id: '1800000000000000001', authorId: otherUserId })));
			await service.pollProxyActor(proxyActor.id);
			fediverse.publishError = undefined;

			await service.resumePendingDeliveries();

			expect(fediverse.reposts.map(repost => repost.repost.twitterPostId)).toEqual(['1800000000000000001']);
			expect(repositories.mirroredReposts.listPending()).toEqual([]);
		});
	});
});
