import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProxyActorFollowService } from '../../src/services/proxy-actor-follow-service.ts';
import { createClock } from '../support/clock.ts';
import { createTestRepositories, remoteActor, seedProxyActor, seedUser, seedVerifiedFediverseAccount } from '../support/database.ts';
import { FakeFediverse } from '../support/fakes.ts';

import type { IncomingFollow } from '../../src/services/proxy-actor-follow-service.ts';
import type { TestRepositories } from '../support/database.ts';

const alice = remoteActor('alice');
const stranger = remoteActor('stranger', 'other.example');
const webOrigin = 'https://rebird.example';

describe('ProxyActorFollowService', () => {
	let repositories: TestRepositories;
	let fediverse: FakeFediverse;
	let clock: ReturnType<typeof createClock>;
	let service: ProxyActorFollowService;

	beforeEach(() => {
		repositories = createTestRepositories();
		seedUser(repositories, 'user-1');
		fediverse = new FakeFediverse();
		clock = createClock();
		service = new ProxyActorFollowService({ ...repositories, fediverse, webOrigin, now: clock.now });
	});

	afterEach(() => repositories.close());

	const follow = (proxyActorId: string, actor: ReturnType<typeof remoteActor>): IncomingFollow => ({
		proxyActorId,
		actorId: actor.id,
		inboxUrl: actor.inboxUrl,
		sharedInboxUrl: null,
		followActivityId: `${actor.id}#follow`,
	});

	describe('decide', () => {
		it('認証済み利用者のフォローを承認, 購読とフォロワーを追加', () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			const proxyActor = seedProxyActor(repositories, '1', 'public_user');

			expect(service.decide(follow(proxyActor.id, alice))).toEqual({ outcome: 'accepted' });

			expect(repositories.subscriptions.findByUserAndProxyActor('user-1', proxyActor.id)).toBeDefined();
			expect(repositories.followers.find(proxyActor.id, alice.id)).toBeDefined();
			expect(repositories.proxyActors.findById(proxyActor.id)?.syncStartedAt).toEqual(clock.now());
		});

		it('未紐付けのActorからのフォローを拒否, DBへ保存しない', () => {
			const proxyActor = seedProxyActor(repositories, '1', 'public_user');

			expect(service.decide(follow(proxyActor.id, stranger))).toEqual({ outcome: 'rejected', reason: 'not_linked' });

			expect(repositories.followers.find(proxyActor.id, stranger.id)).toBeUndefined();
			expect(repositories.proxyActors.isPollable(proxyActor.id)).toBe(false);
		});

		it('存在しないProxy Actorへのフォローをunknown_proxy_actorで拒否', () => {
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);

			expect(service.decide(follow('missing', alice))).toEqual({ outcome: 'rejected', reason: 'unknown_proxy_actor' });
		});
	});

	describe('inviteToSignUp', () => {
		it('未紐付けActorへの案内DMを1日1回まで送信', async () => {
			await service.inviteToSignUp(stranger);
			clock.advance({ hours: 23 });
			await service.inviteToSignUp(stranger);
			clock.advance({ hours: 1 });
			await service.inviteToSignUp(stranger);

			expect(fediverse.directMessages).toHaveLength(2);
			expect(fediverse.directMessages[0]?.target).toEqual(stranger);
			expect(fediverse.directMessages[0]?.text).toContain(webOrigin);
		});

		it('案内DMの送信が失敗した時例外を投げずに終了', async () => {
			fediverse.directMessageError = new Error('network');

			await expect(service.inviteToSignUp(stranger)).resolves.toBeUndefined();
		});
	});
});
