import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TwitterClientError } from '../../src/clients/twitter/errors.ts';
import { SubscriptionService } from '../../src/services/subscription-service.ts';
import { createClock } from '../support/clock.ts';
import { createTestRepositories, remoteActor, seedTwitterAccount, seedUser, seedVerifiedFediverseAccount } from '../support/database.ts';
import { FakeFediverse, FakePublicTwitter, FakeTwitter, publicProfile } from '../support/fakes.ts';

import type { TestRepositories } from '../support/database.ts';

const alice = remoteActor('alice');
const bob = remoteActor('bob');
const target = { id: '1234567890', screenName: 'rebird_test', protected: false };

describe('SubscriptionService', () => {
	let repositories: TestRepositories;
	let twitter: FakeTwitter;
	let publicTwitter: FakePublicTwitter;
	let fediverse: FakeFediverse;
	let clock: ReturnType<typeof createClock>;
	let service: SubscriptionService;

	beforeEach(() => {
		repositories = createTestRepositories();
		seedUser(repositories, 'user-1');
		seedUser(repositories, 'user-2');
		twitter = new FakeTwitter();
		twitter.profiles.set('rebird_test', target);
		twitter.profiles.set('locked', { id: '42', screenName: 'locked', protected: true });
		publicTwitter = new FakePublicTwitter();
		fediverse = new FakeFediverse();
		clock = createClock();
		service = new SubscriptionService({ ...repositories, twitter, publicTwitter, fediverse, now: clock.now });
	});

	afterEach(() => repositories.close());

	const seedAccounts = (userId: string, actor: ReturnType<typeof remoteActor>, twitterUserId: string) => {
		seedVerifiedFediverseAccount(repositories, userId, actor);
		return seedTwitterAccount(repositories, userId, { twitterUserId, screenName: `user_${twitterUserId}` });
	};

	describe('add', () => {
		it('認証済みFediverseアカウントがない時購読追加をinvalid_stateで拒否', async () => {
			await expect(service.add('user-1', 'rebird_test')).rejects.toMatchObject({ code: 'invalid_state' });
		});

		it('有効なTwitterアカウントがない時購読追加をinvalid_stateで拒否', async () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			await expect(service.add('user-1', 'rebird_test')).rejects.toMatchObject({ code: 'invalid_state' });

			const account = seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'alice' });
			repositories.twitterAccounts.markExpired(account.id, 'expired', clock.now());
			await expect(service.add('user-1', 'rebird_test')).rejects.toMatchObject({ code: 'invalid_state' });
			expect(twitter.lookups).toHaveLength(0);
		});

		it('存在しないscreen nameの購読追加でnot_foundを返却', async () => {
			seedAccounts('user-1', alice, '1');

			await expect(service.add('user-1', 'nobody')).rejects.toMatchObject({ code: 'not_found' });
		});

		it('鍵アカウントの購読を追加', async () => {
			seedAccounts('user-1', alice, '1');

			await expect(service.add('user-1', 'locked')).resolves.toMatchObject({ proxyActor: { twitterUserId: '42' } });
			expect(repositories.proxyActors.listPollable()).toHaveLength(1);
		});

		it('Proxy Actorを作成, 初回購読でsyncStartedAtを設定, 2人目以降では維持', async () => {
			const account = seedAccounts('user-1', alice, '1');
			seedAccounts('user-2', bob, '2');

			const first = await service.add('user-1', 'rebird_test');
			expect(twitter.lookups[0]?.session).toEqual({ accountId: account.id, twitterUserId: '1' });
			expect(first).toMatchObject({
				userId: 'user-1',
				following: false,
				proxyActor: { twitterUserId: target.id, username: target.screenName },
			});
			const startedAt = clock.now();
			expect(repositories.proxyActors.findById(first.proxyActorId)?.syncStartedAt).toEqual(startedAt);

			clock.advance({ hours: 1 });
			const second = await service.add('user-2', 'rebird_test');
			expect(second.proxyActorId).toBe(first.proxyActorId);
			expect(repositories.proxyActors.findById(first.proxyActorId)?.syncStartedAt).toEqual(startedAt);
		});

		it('Proxy Actorの新規作成でfxtwitterのプロフィールを保存, 既存への追加では上書きしない', async () => {
			seedAccounts('user-1', alice, '1');
			seedAccounts('user-2', bob, '2');
			publicTwitter.profiles.set(target.id, publicProfile({ ...target, name: 'Rebird', description: 'bio' }));

			const first = await service.add('user-1', 'rebird_test');
			publicTwitter.profiles.set(target.id, publicProfile({ ...target, name: 'Renamed' }));
			const second = await service.add('user-2', 'rebird_test');

			expect(first.proxyActor).toMatchObject({ displayName: 'Rebird', bio: 'bio' });
			expect(second.proxyActor).toMatchObject({ displayName: 'Rebird', bio: 'bio' });
		});

		it('fxtwitterの取得に失敗した時プロフィールなしで購読を追加', async () => {
			seedAccounts('user-1', alice, '1');
			publicTwitter.profileError = new Error('network');

			await expect(service.add('user-1', 'rebird_test')).resolves.toMatchObject({ proxyActor: { displayName: null, actorRevision: 0 } });
		});

		it('同じアカウントの重複購読でconflictを返却', async () => {
			seedAccounts('user-1', alice, '1');
			await service.add('user-1', 'rebird_test');

			await expect(service.add('user-1', 'rebird_test')).rejects.toMatchObject({ code: 'conflict' });
		});

		it('セッションエラーが発生した時Twitterアカウントをexpiredへ更新, invalid_stateを返却', async () => {
			const account = seedAccounts('user-1', alice, '1');
			twitter.errors.set(account.id, new TwitterClientError('session_expired', 'signed out'));

			await expect(service.add('user-1', 'rebird_test')).rejects.toMatchObject({ code: 'invalid_state' });
			expect(repositories.twitterAccounts.findById(account.id)).toMatchObject({ status: 'expired', lastError: 'signed out' });
		});

		it('セッションエラー以外のTwitterClientErrorをtwitter_unavailableへ変換, アカウントを有効のまま維持', async () => {
			const account = seedAccounts('user-1', alice, '1');
			twitter.errors.set(account.id, new TwitterClientError('unavailable', 'down'));

			await expect(service.add('user-1', 'rebird_test')).rejects.toMatchObject({ code: 'twitter_unavailable' });
			expect(repositories.twitterAccounts.findById(account.id)?.status).toBe('active');
		});
	});

	describe('list and detail', () => {
		it('紐付け済みFediverseアカウントのフォロー状態を一覧と詳細へ反映', async () => {
			seedAccounts('user-1', alice, '1');
			const subscription = await service.add('user-1', 'rebird_test');
			repositories.followers.save({
				proxyActorId: subscription.proxyActorId,
				actorId: alice.id,
				inboxUrl: alice.inboxUrl,
				sharedInboxUrl: null,
				followActivityId: `${alice.id}#follows/1`,
			});

			expect(service.list('user-1')).toEqual([expect.objectContaining({ id: subscription.id, following: true })]);
			expect(service.getDetail('user-1', subscription.id)).toMatchObject({ id: subscription.id, following: true, recentPosts: [] });
			expect(service.list('user-2')).toEqual([]);
		});

		it('宛先限定の投稿を配送先に含まれる利用者の詳細だけへ表示', async () => {
			seedAccounts('user-1', alice, '1');
			seedAccounts('user-2', bob, '2');
			const subscription = await service.add('user-1', 'locked');
			const other = await service.add('user-2', 'locked');
			const post = (twitterPostId: string, audience: 'public' | 'limited') => ({
				proxyActorId: subscription.proxyActorId,
				twitterPostId,
				text: twitterPostId,
				publishedAt: clock.now(),
				audience,
			});
			repositories.mirroredPosts.startAndAdvanceCursor(post('1', 'public'), [], clock.now());
			repositories.mirroredPosts.startAndAdvanceCursor(post('2', 'limited'), [alice.id], clock.now());

			const visible = (userId: string, id: string) => service.getDetail(userId, id).recentPosts.map(recent => recent.twitterPostId);
			expect(visible('user-1', subscription.id).toSorted()).toEqual(['1', '2']);
			expect(visible('user-2', other.id)).toEqual(['1']);
		});

		it('他の利用者の購読詳細の取得でnot_foundを返却', async () => {
			seedAccounts('user-1', alice, '1');
			const subscription = await service.add('user-1', 'rebird_test');

			expect(() => service.getDetail('user-2', subscription.id)).toThrow(expect.objectContaining({ code: 'not_found' }));
		});
	});

	describe('remove', () => {
		it('購読を削除, 紐付け済みアカウントのフォローをReject', async () => {
			seedAccounts('user-1', alice, '1');
			const subscription = await service.add('user-1', 'rebird_test');
			const follower = {
				proxyActorId: subscription.proxyActorId,
				actorId: alice.id,
				inboxUrl: alice.inboxUrl,
				sharedInboxUrl: null,
				followActivityId: `${alice.id}#follows/1`,
			};
			repositories.followers.save(follower);

			await service.remove('user-1', subscription.id);

			expect(service.list('user-1')).toEqual([]);
			expect(repositories.followers.find(subscription.proxyActorId, alice.id)).toBeUndefined();
			expect(fediverse.rejects).toEqual([
				{
					proxyActorId: subscription.proxyActorId,
					follower: expect.objectContaining({ actorId: alice.id, followActivityId: follower.followActivityId }),
				},
			]);
		});

		it('フォローしていない状態での購読削除はRejectを送信しない', async () => {
			seedAccounts('user-1', alice, '1');
			const subscription = await service.add('user-1', 'rebird_test');

			await service.remove('user-1', subscription.id);

			expect(fediverse.rejects).toHaveLength(0);
		});

		it('他の利用者の購読削除でnot_foundを返却', async () => {
			seedAccounts('user-1', alice, '1');
			const subscription = await service.add('user-1', 'rebird_test');

			await expect(service.remove('user-2', subscription.id)).rejects.toMatchObject({ code: 'not_found' });
			expect(service.list('user-1')).toHaveLength(1);
		});
	});
});
