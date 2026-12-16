import { randomUUID } from 'node:crypto';
import { and, eq, exists, or, sql } from 'drizzle-orm';
import { actorKeyPairs, followers, proxyActors, subscriptions } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { ProxyActor, ProxyActorProfile } from '../entities/proxy-actor.ts';

export type ActorKeyPairRecord = typeof actorKeyPairs.$inferSelect;
export type NewActorKeyPair = Pick<ActorKeyPairRecord, 'algorithm' | 'privateKeyJwk' | 'publicKeyJwk'>;
export type ProxyActorPollUpdate = Partial<Pick<ProxyActor, 'twitterCursor' | 'lastPolledAt' | 'lastPollError' | 'repostsCheckedAt'>>;

export class ProxyActorRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	findById(id: string): ProxyActor | undefined {
		return this.#db.select().from(proxyActors).where(eq(proxyActors.id, id)).get();
	}

	findByUsername(username: string): ProxyActor | undefined {
		return this.#db
			.select()
			.from(proxyActors)
			.where(sql`lower(${proxyActors.username}) = lower(${username})`)
			.get();
	}

	findByTwitterUserId(twitterUserId: string): ProxyActor | undefined {
		return this.#db.select().from(proxyActors).where(eq(proxyActors.twitterUserId, twitterUserId)).get();
	}

	// 購読者かフォロワーがいるProxy Actor
	listPollable(): ProxyActor[] {
		return this.#db.select().from(proxyActors).where(this.#hasAudience()).orderBy(proxyActors.createdAt).all();
	}

	isPollable(id: string): boolean {
		return (
			this.#db
				.select({ id: proxyActors.id })
				.from(proxyActors)
				.where(and(eq(proxyActors.id, id), this.#hasAudience()))
				.get() !== undefined
		);
	}

	#hasAudience() {
		return or(
			exists(this.#db.select().from(subscriptions).where(eq(subscriptions.proxyActorId, proxyActors.id))),
			exists(this.#db.select().from(followers).where(eq(followers.proxyActorId, proxyActors.id))),
		);
	}

	saveForTwitterUser(twitterUserId: string, username: string): ProxyActor {
		return this.#db.transaction(tx => {
			const existing = tx.select().from(proxyActors).where(eq(proxyActors.twitterUserId, twitterUserId)).get();
			if (existing === undefined) {
				return tx.insert(proxyActors).values({ id: randomUUID(), twitterUserId, username }).returning().get();
			}
			if (existing.username === username) {
				return existing;
			}
			return tx.update(proxyActors).set({ username }).where(eq(proxyActors.id, existing.id)).returning().get();
		});
	}

	updatePollState(id: string, update: ProxyActorPollUpdate): void {
		this.#db.update(proxyActors).set(update).where(eq(proxyActors.id, id)).run();
	}

	// 変更なし時はundefined
	updateProfile(id: string, profile: ProxyActorProfile): ProxyActor | undefined {
		return this.#db.transaction(tx => {
			const current = tx.select().from(proxyActors).where(eq(proxyActors.id, id)).get();
			if (current === undefined) return undefined;
			const keys = ['displayName', 'bio', 'avatarUrl', 'bannerUrl', 'twitterProtected', 'actorRevision'] as const;
			if (keys.every(key => current[key] === profile[key])) return undefined;
			return tx.update(proxyActors).set(profile).where(eq(proxyActors.id, id)).returning().get();
		});
	}

	findKeyPairs(actorIdentifier: string): ActorKeyPairRecord[] {
		return this.#db.select().from(actorKeyPairs).where(eq(actorKeyPairs.actorIdentifier, actorIdentifier)).all();
	}

	// 同時生成時は先行保存の鍵を採用
	saveKeyPairsIfAbsent(actorIdentifier: string, keyPairs: NewActorKeyPair[]): ActorKeyPairRecord[] {
		return this.#db.transaction(tx => {
			tx.insert(actorKeyPairs)
				.values(keyPairs.map(keyPair => ({ ...keyPair, actorIdentifier })))
				.onConflictDoNothing()
				.run();
			return tx.select().from(actorKeyPairs).where(eq(actorKeyPairs.actorIdentifier, actorIdentifier)).all();
		});
	}
}
