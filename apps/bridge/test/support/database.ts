import { openDatabase } from '../../src/db/client.ts';
import { users } from '../../src/db/schema.ts';
import { DeferredTwitterPostRepository } from '../../src/repositories/deferred-twitter-post-repository.ts';
import { FediverseAccountRepository } from '../../src/repositories/fediverse-account-repository.ts';
import { FollowerRepository } from '../../src/repositories/follower-repository.ts';
import { MirroredLikeRepository } from '../../src/repositories/mirrored-like-repository.ts';
import { MirroredPostRepository } from '../../src/repositories/mirrored-post-repository.ts';
import { MirroredRepostRepository } from '../../src/repositories/mirrored-repost-repository.ts';
import { ProxyActorRepository } from '../../src/repositories/proxy-actor-repository.ts';
import { RecoveryPhraseRepository } from '../../src/repositories/recovery-phrase-repository.ts';
import { SubscriptionRepository } from '../../src/repositories/subscription-repository.ts';
import { TwitterAccountRepository } from '../../src/repositories/twitter-account-repository.ts';
import { TwitterActionRepository } from '../../src/repositories/twitter-action-repository.ts';

import type { FediverseAccount } from '../../src/entities/fediverse-account.ts';
import type { ProxyActor } from '../../src/entities/proxy-actor.ts';
import type { Subscription } from '../../src/entities/subscription.ts';
import type { TwitterAccount } from '../../src/entities/twitter-account.ts';
import type { FediverseAccountUpdate } from '../../src/repositories/fediverse-account-repository.ts';

export function createTestRepositories() {
	const { db, close } = openDatabase(':memory:');
	return {
		db,
		close,
		fediverseAccounts: new FediverseAccountRepository(db),
		twitterAccounts: new TwitterAccountRepository(db),
		proxyActors: new ProxyActorRepository(db),
		followers: new FollowerRepository(db),
		subscriptions: new SubscriptionRepository(db),
		mirroredPosts: new MirroredPostRepository(db),
		mirroredLikes: new MirroredLikeRepository(db),
		mirroredReposts: new MirroredRepostRepository(db),
		deferredTwitterPosts: new DeferredTwitterPostRepository(db),
		twitterActions: new TwitterActionRepository(db),
		recoveryPhrases: new RecoveryPhraseRepository(db),
	};
}

export type TestRepositories = ReturnType<typeof createTestRepositories>;

export const seedTime = Temporal.Instant.from('2026-12-01T00:00:00Z');

export function seedUser(repositories: TestRepositories, id: string): void {
	const now = new Date(seedTime.epochMilliseconds);
	repositories.db
		.insert(users)
		.values({ id, name: id, email: `${id}@users.rebird.invalid`, createdAt: now, updatedAt: now })
		.run();
}

export type RemoteActorFixture = { id: string; handle: string; inboxUrl: string };

export function remoteActor(name: string, host = 'social.example'): RemoteActorFixture {
	return { id: `https://${host}/users/${name}`, handle: `@${name}@${host}`, inboxUrl: `https://${host}/users/${name}/inbox` };
}

export function seedVerifiedFediverseAccount(
	repositories: TestRepositories,
	userId: string,
	actor: RemoteActorFixture,
	update: FediverseAccountUpdate = {},
): FediverseAccount {
	const id = `fediverse-${userId}`;
	repositories.fediverseAccounts.savePending({
		id,
		userId,
		actorId: actor.id,
		handle: actor.handle,
		inboxUrl: actor.inboxUrl,
		verificationCodeHash: null,
		verificationSentAt: null,
		verificationExpiresAt: null,
	});
	repositories.fediverseAccounts.markVerifiedIfPending(id, seedTime);
	if (Object.keys(update).length > 0) repositories.fediverseAccounts.update(id, update);
	return required(repositories.fediverseAccounts.findByUserId(userId), 'fediverse account');
}

export function seedTwitterAccount(
	repositories: TestRepositories,
	userId: string,
	viewer: { twitterUserId: string; screenName: string },
	now: Temporal.Instant = seedTime,
): TwitterAccount {
	repositories.twitterAccounts.saveSignedIn({ id: `twitter-${userId}`, userId, ...viewer }, now);
	return required(repositories.twitterAccounts.findByUserId(userId), 'twitter account');
}

export function seedProxyActor(repositories: TestRepositories, twitterUserId: string, username: string): ProxyActor {
	return repositories.proxyActors.saveForTwitterUser(twitterUserId, username);
}

export function seedSubscription(
	repositories: TestRepositories,
	userId: string,
	proxyActorId: string,
	now: Temporal.Instant = seedTime,
): Subscription {
	return required(repositories.subscriptions.create(userId, proxyActorId, now) ?? undefined, 'subscription');
}

export function required<T>(value: T | undefined, name: string): T {
	if (value === undefined) throw new Error(`Expected ${name} to exist`);
	return value;
}
