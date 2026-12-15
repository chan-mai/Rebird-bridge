import { randomUUID } from 'node:crypto';
import { and, count, desc, eq, getTableColumns } from 'drizzle-orm';
import { followers, proxyActors, subscriptions, twitterAccounts } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { Subscription, SubscriptionWithProxyActor } from '../entities/subscription.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';

export class SubscriptionRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	listByUser(userId: string): SubscriptionWithProxyActor[] {
		return this.#selectWithProxyActor()
			.where(eq(subscriptions.userId, userId))
			.orderBy(desc(subscriptions.createdAt))
			.all()
			.map(toSubscriptionWithProxyActor);
	}

	findForUser(userId: string, id: string): SubscriptionWithProxyActor | undefined {
		const row = this.#selectWithProxyActor()
			.where(and(eq(subscriptions.id, id), eq(subscriptions.userId, userId)))
			.get();
		return row === undefined ? undefined : toSubscriptionWithProxyActor(row);
	}

	findByUserAndProxyActor(userId: string, proxyActorId: string): Subscription | undefined {
		return this.#db
			.select()
			.from(subscriptions)
			.where(and(eq(subscriptions.userId, userId), eq(subscriptions.proxyActorId, proxyActorId)))
			.get();
	}

	// 購読者とフォロワーの不在期間の投稿除外
	create(userId: string, proxyActorId: string, now: Temporal.Instant): Subscription | null {
		return this.#db.transaction(tx => {
			const subscribers = tx.select({ value: count() }).from(subscriptions).where(eq(subscriptions.proxyActorId, proxyActorId)).get();
			const following = tx.select({ value: count() }).from(followers).where(eq(followers.proxyActorId, proxyActorId)).get();
			const inserted = tx
				.insert(subscriptions)
				.values({ id: randomUUID(), userId, proxyActorId, createdAt: now })
				.onConflictDoNothing()
				.returning()
				.all();
			const subscription = inserted[0];
			if (subscription !== undefined && (subscribers?.value ?? 0) + (following?.value ?? 0) === 0) {
				tx.update(proxyActors).set({ syncStartedAt: now }).where(eq(proxyActors.id, proxyActorId)).run();
			}
			return subscription ?? null;
		});
	}

	delete(id: string): void {
		this.#db.delete(subscriptions).where(eq(subscriptions.id, id)).run();
	}

	// 取得候補, 先に購読した利用者優先
	listPollingAccounts(proxyActorId: string): TwitterAccount[] {
		return this.#db
			.select(getTableColumns(twitterAccounts))
			.from(subscriptions)
			.innerJoin(twitterAccounts, eq(twitterAccounts.userId, subscriptions.userId))
			.where(and(eq(subscriptions.proxyActorId, proxyActorId), eq(twitterAccounts.status, 'active')))
			.orderBy(subscriptions.createdAt)
			.all();
	}

	#selectWithProxyActor() {
		return this.#db
			.select({ subscription: getTableColumns(subscriptions), proxyActor: getTableColumns(proxyActors) })
			.from(subscriptions)
			.innerJoin(proxyActors, eq(subscriptions.proxyActorId, proxyActors.id));
	}
}

function toSubscriptionWithProxyActor(row: { subscription: Subscription; proxyActor: ProxyActor }): SubscriptionWithProxyActor {
	return { ...row.subscription, proxyActor: row.proxyActor };
}
