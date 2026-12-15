import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { currentProxyActorRevision, toProxyActorProfile } from '../../src/entities/proxy-actor.ts';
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

import type { ProxyActor } from '../../src/entities/proxy-actor.ts';
import type { TwitterAccount } from '../../src/entities/twitter-account.ts';
import type { TestRepositories } from '../support/database.ts';

const targetUserId = '1234567890';

describe('TwitterToFediverseService', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let publicTwitter: FakePublicTwitter;
	let fediverse: FakeFediverse;
	let clock: ReturnType<typeof createClock>;
	let service: TwitterToFediverseService;
	let proxyActor: ProxyActor;
	let firstAccount: TwitterAccount;
	let secondAccount: TwitterAccount;

	beforeEach(() => {
		repositories = createTestRepositories();
		twitter = new FakeTwitter();
		publicTwitter = new FakePublicTwitter();
		// 既定は鍵アカウント, 購読者のセッションで取得
		publicTwitter.profiles.set(targetUserId, publicProfile({ id: targetUserId, screenName: 'rebird_test', protected: true }));
		fediverse = new FakeFediverse();
		clock = createClock();
		const proxyActorLookup = new ProxyActorService({ ...repositories, publicTwitter, now: clock.now });
		const references = new ReferencedPostService({ ...repositories, proxyActorLookup, fediverse, now: clock.now });
		service = new TwitterToFediverseService({ ...repositories, references, twitter, publicTwitter, fediverse, now: clock.now });
		seedUser(repositories, 'user-1');
		seedUser(repositories, 'user-2');
		firstAccount = seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'alice' });
		secondAccount = seedTwitterAccount(repositories, 'user-2', { twitterUserId: '2', screenName: 'bob' });
		proxyActor = seedProxyActor(repositories, targetUserId, 'rebird_test');
		seedSubscription(repositories, 'user-1', proxyActor.id, clock.now());
		seedSubscription(repositories, 'user-2', proxyActor.id, clock.now().add({ seconds: 1 }));
	});

	afterEach(() => repositories.close());

	const reload = () => required(repositories.proxyActors.findById(proxyActor.id), 'proxy actor');
	const setPosts = (...posts: ReturnType<typeof twitterPost>[]) => twitter.posts.set(targetUserId, posts);
	const makePublic = () => publicTwitter.profiles.set(targetUserId, publicProfile({ id: targetUserId, screenName: 'rebird_test' }));
	const followProxyActor = (userId: string, name: string) => {
		const actor = remoteActor(name);
		seedVerifiedFediverseAccount(repositories, userId, actor);
		repositories.followers.save({
			proxyActorId: proxyActor.id,
			actorId: actor.id,
			inboxUrl: actor.inboxUrl,
			sharedInboxUrl: 'https://social.example/inbox',
			followActivityId: `${actor.id}#follows/1`,
		});
		return actor;
	};
	const startAction = (overrides: { status?: 'unknown'; text?: string } = {}) => {
		const action = required(
			repositories.twitterActions.start(
				{
					userId: 'user-1',
					kind: 'post',
					twitterUserId: targetUserId,
					fediverseObjectId: 'https://social.example/notes/1',
					targetTwitterPostId: null,
					text: overrides.text ?? 'from fediverse',
				},
				clock.now(),
			) ?? undefined,
			'twitter action',
		);
		if (overrides.status === 'unknown') repositories.twitterActions.markUnknown(action.id, 'timeout', clock.now());
		return action;
	};

	it('最初の購読者のアカウントで鍵アカウントを取得, 新しい投稿を古い順に配送', async () => {
		setPosts(twitterPost({ id: '1900000000000000002' }), twitterPost({ id: '1900000000000000001' }));

		const result = await service.pollProxyActor(proxyActor.id);

		expect(result).toEqual({ outcome: 'polled', published: 2 });
		// 2件目は宛先決定のための閲覧確認
		expect(twitter.listCalls).toEqual([
			{ session: { accountId: firstAccount.id, twitterUserId: '1' }, userId: targetUserId },
			{ session: { accountId: secondAccount.id, twitterUserId: '2' }, userId: targetUserId },
		]);
		expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001', '1900000000000000002']);
		expect(repositories.mirroredPosts.listPending()).toEqual([]);
		expect(reload()).toMatchObject({ twitterCursor: '1900000000000000002', lastPollError: null });
		expect(reload().lastPolledAt).toEqual(clock.now());
	});

	it('セッションエラーが発生した時先行アカウントをexpiredへ更新, 次の購読者で取得を継続', async () => {
		twitter.errors.set(firstAccount.id, new TwitterClientError('session_expired', 'signed out'));
		setPosts(twitterPost({ id: '1900000000000000001' }));

		const result = await service.pollProxyActor(proxyActor.id);

		expect(result).toEqual({ outcome: 'polled', published: 1 });
		expect(twitter.listCalls.map(call => call.session.accountId)).toEqual([firstAccount.id, secondAccount.id]);
		expect(repositories.twitterAccounts.findById(firstAccount.id)).toMatchObject({ status: 'expired', lastError: 'signed out' });
		expect(repositories.twitterAccounts.findById(secondAccount.id)?.status).toBe('active');
	});

	it('セッション以外のエラーでアカウントを有効のまま維持, 全購読者が失敗した時エラーを記録', async () => {
		twitter.errors.set(firstAccount.id, new TwitterClientError('unavailable', 'down'));
		twitter.errors.set(secondAccount.id, new TwitterClientError('api_changed', 'changed'));

		const result = await service.pollProxyActor(proxyActor.id);

		const error = 'No subscriber can view the protected Twitter account: unavailable: down; api_changed: changed';
		expect(result).toEqual({ outcome: 'failed', error });
		expect(reload()).toMatchObject({ twitterCursor: null, lastPollError: error });
		expect(repositories.twitterAccounts.findById(firstAccount.id)?.status).toBe('active');
	});

	it('鍵アカウントの購読者に有効なTwitterアカウントがない時取得を実行せず失敗を記録', async () => {
		repositories.twitterAccounts.markExpired(firstAccount.id, 'x', clock.now());
		repositories.twitterAccounts.markExpired(secondAccount.id, 'x', clock.now());

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'failed', error: 'No subscriber is signed in to Twitter' });
		expect(twitter.listCalls).toHaveLength(0);
	});

	it('非公開, 返信, 本文と添付と引用のない投稿, 他者投稿, 同期開始前の投稿を除外, twitterCursorを更新', async () => {
		makePublic();
		publicTwitter.posts.set(targetUserId, [
			twitterPost({ id: '1900000000000000001', authorProtected: true }),
			twitterPost({ id: '1900000000000000002', isReply: true }),
			twitterPost({ id: '1900000000000000003', text: ' ' }),
			twitterPost({ id: '1900000000000000006', authorId: '999' }),
			twitterPost({ id: '1900000000000000007', createdAt: clock.now().subtract({ minutes: 1 }) }),
			twitterPost({ id: '1900000000000000008', text: 'public' }),
		]);

		const result = await service.pollProxyActor(proxyActor.id);

		expect(result).toEqual({ outcome: 'polled', published: 1 });
		expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000008']);
		expect(reload().twitterCursor).toBe('1900000000000000008');
	});

	it('twitterCursor以前の投稿を再配送せず新規投稿だけを配送', async () => {
		setPosts(twitterPost({ id: '1900000000000000001' }));
		await service.pollProxyActor(proxyActor.id);
		setPosts(twitterPost({ id: '1900000000000000001' }), twitterPost({ id: '1900000000000000002' }));

		const result = await service.pollProxyActor(proxyActor.id);

		expect(result).toEqual({ outcome: 'polled', published: 1 });
		expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001', '1900000000000000002']);
	});

	it('twitterCursorをリセットした後の再取得で配送済みの投稿を再配送しない', async () => {
		setPosts(twitterPost({ id: '1900000000000000001' }));
		await service.pollProxyActor(proxyActor.id);
		repositories.proxyActors.updatePollState(proxyActor.id, { twitterCursor: null });

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 0 });
		expect(fediverse.published).toHaveLength(1);
	});

	it('FediverseからBridge経由で送信した投稿を再配送しない', async () => {
		const action = startAction();
		repositories.twitterActions.markSucceeded(action.id, { resultTwitterPostId: '1900000000000000001' }, clock.now());
		setPosts(twitterPost({ id: '1900000000000000001', text: 'from fediverse' }));

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 0 });
		expect(reload().twitterCursor).toBe('1900000000000000001');
	});

	it('BridgeからTwitterへの投稿処理中は取得をスキップ', async () => {
		startAction();
		setPosts(twitterPost({ id: '1900000000000000001' }));

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'skipped', reason: 'posting_in_progress' });
		expect(twitter.listCalls).toHaveLength(0);
	});

	it('取得中にBridgeの投稿処理が開始された時取り込みとtwitterCursorの更新をスキップ', async () => {
		setPosts(twitterPost({ id: '1900000000000000001' }));
		twitter.onListUserPosts = () => {
			startAction();
		};

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'skipped', reason: 'posting_in_progress' });
		expect(reload().twitterCursor).toBeNull();
	});

	it('結果不明の操作と本文が一致する投稿を配送せずsucceededへ確定', async () => {
		const action = startAction({ status: 'unknown', text: 'from  fediverse' });
		setPosts(twitterPost({ id: '1900000000000000001', text: 'from fediverse', createdAt: clock.now().add({ minutes: 2 }) }));

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 0 });
		expect(repositories.twitterActions.findById(action.id)).toMatchObject({
			status: 'succeeded',
			resultTwitterPostId: '1900000000000000001',
		});
	});

	it('配送に失敗した投稿をpendingのまま保持, 再開処理で配送を完了', async () => {
		fediverse.publishError = new Error('queue down');
		setPosts(twitterPost({ id: '1900000000000000001' }));

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 0 });
		expect(repositories.mirroredPosts.listPending()).toHaveLength(1);
		expect(reload().twitterCursor).toBe('1900000000000000001');

		fediverse.publishError = undefined;
		await service.resumePendingDeliveries();

		expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001']);
		expect(repositories.mirroredPosts.listPending()).toEqual([]);
		expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')?.status).toBe('delivered');
	});

	it('pollAllで保留配送の再開と購読中Proxy Actorの取得を実行', async () => {
		fediverse.publishError = new Error('queue down');
		setPosts(twitterPost({ id: '1900000000000000001' }));
		await service.pollProxyActor(proxyActor.id);
		fediverse.publishError = undefined;
		setPosts(twitterPost({ id: '1900000000000000001' }), twitterPost({ id: '1900000000000000002' }));

		await service.pollAll();

		expect(fediverse.published.map(post => post.twitterPostId)).toEqual(['1900000000000000001', '1900000000000000002']);
	});

	it('公開アカウントはTwitterセッションを使わずfxtwitterから取得, 公開で配送', async () => {
		makePublic();
		publicTwitter.posts.set(targetUserId, [twitterPost({ id: '1900000000000000001' })]);

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 1 });
		expect(publicTwitter.listCalls).toEqual(['rebird_test']);
		expect(twitter.listCalls).toHaveLength(0);
		expect(fediverse.published).toEqual([expect.objectContaining({ twitterPostId: '1900000000000000001', recipients: undefined })]);
		expect(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001')?.audience).toBe('public');
	});

	it('公開アカウントでfxtwitterが失敗した時Twitterセッションへ切り替えずエラーを記録', async () => {
		makePublic();
		publicTwitter.postsError = new TwitterClientError('unavailable', 'fxtwitter feed request failed with HTTP 500');

		const result = await service.pollProxyActor(proxyActor.id);

		expect(result).toEqual({ outcome: 'failed', error: 'unavailable: fxtwitter feed request failed with HTTP 500' });
		expect(twitter.listCalls).toHaveLength(0);
	});

	it('fxtwitterでアカウントが見つからない時エラーを記録', async () => {
		publicTwitter.profiles.delete(targetUserId);

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'failed', error: 'The Twitter account was not found' });
	});

	it('プロフィールを保存, 変更があった時ActorのUpdateを送信, 未変更の取得では送信しない', async () => {
		const profile = publicProfile({
			id: targetUserId,
			screenName: 'rebird_test',
			name: 'Rebird',
			description: 'bio',
			avatarUrl: 'https://pbs.twimg.com/profile_images/1/a_400x400.jpg',
			bannerUrl: 'https://pbs.twimg.com/profile_banners/1/2/1500x500',
		});
		publicTwitter.profiles.set(targetUserId, profile);

		await service.pollProxyActor(proxyActor.id);
		await service.pollProxyActor(proxyActor.id);

		expect(reload()).toMatchObject({
			displayName: 'Rebird',
			bio: 'bio',
			avatarUrl: profile.avatarUrl,
			bannerUrl: profile.bannerUrl,
			twitterProtected: false,
		});
		expect(fediverse.actorUpdates.map(actor => actor.displayName)).toEqual(['Rebird']);

		publicTwitter.profiles.set(targetUserId, { ...profile, protected: true });
		await service.pollProxyActor(proxyActor.id);

		expect(fediverse.actorUpdates.map(actor => actor.twitterProtected)).toEqual([false, true]);
	});

	it('保存済みのactorRevisionが古い時Updateを送信, 最新のリビジョンへ更新', async () => {
		const profile = publicProfile({ id: targetUserId, screenName: 'rebird_test', name: 'Rebird' });
		publicTwitter.profiles.set(targetUserId, profile);
		repositories.proxyActors.updateProfile(proxyActor.id, {
			...toProxyActorProfile(profile),
			actorRevision: currentProxyActorRevision - 1,
		});

		await service.pollProxyActor(proxyActor.id);

		expect(fediverse.actorUpdates.map(actor => actor.actorRevision)).toEqual([currentProxyActorRevision]);
		expect(reload().actorRevision).toBe(currentProxyActorRevision);
	});

	it('鍵アカウントの投稿を閲覧可能なフォロワーだけに宛先限定で配送', async () => {
		const alice = followProxyActor('user-1', 'alice');
		followProxyActor('user-2', 'bob');
		// 2人目は鍵アカウントを閲覧不可
		twitter.errors.set(secondAccount.id, new TwitterClientError('api_changed', 'UserTweets response has no timeline'));
		setPosts(twitterPost({ id: '1900000000000000001', authorProtected: true }));

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 1 });

		const mirrored = required(repositories.mirroredPosts.find(proxyActor.id, '1900000000000000001'), 'mirrored post');
		expect(mirrored.audience).toBe('limited');
		expect(repositories.mirroredPosts.listRecipients(mirrored.id)).toEqual([alice.id]);
		expect(fediverse.published).toEqual([
			expect.objectContaining({
				twitterPostId: '1900000000000000001',
				recipients: { addressees: [alice.id], inboxes: [{ actorId: alice.id, inboxUrl: alice.inboxUrl }] },
			}),
		]);
	});

	it('鍵アカウントに新しい投稿がない時他の購読者での閲覧確認を実行しない', async () => {
		setPosts();

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({
			outcome: 'failed',
			error: 'No subscriber can view the protected Twitter account',
		});
		setPosts(twitterPost({ id: '1900000000000000001' }));
		await service.pollProxyActor(proxyActor.id);
		twitter.listCalls.length = 0;

		expect(await service.pollProxyActor(proxyActor.id)).toEqual({ outcome: 'polled', published: 0 });
		expect(twitter.listCalls.map(call => call.session.accountId)).toEqual([firstAccount.id]);
	});
});
