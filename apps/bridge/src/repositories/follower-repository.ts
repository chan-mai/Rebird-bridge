import { and, count, eq } from 'drizzle-orm';
import { followers } from '../db/schema.ts';

import type { Db } from '../db/client.ts';

export type Follower = typeof followers.$inferSelect;
export type NewFollower = Pick<Follower, 'proxyActorId' | 'actorId' | 'inboxUrl' | 'sharedInboxUrl' | 'followActivityId'>;

export class FollowerRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	save(follower: NewFollower): void {
		this.#db
			.insert(followers)
			.values(follower)
			.onConflictDoUpdate({
				target: [followers.proxyActorId, followers.actorId],
				set: { inboxUrl: follower.inboxUrl, sharedInboxUrl: follower.sharedInboxUrl, followActivityId: follower.followActivityId },
			})
			.run();
	}

	find(proxyActorId: string, actorId: string): Follower | undefined {
		return this.#db
			.select()
			.from(followers)
			.where(and(eq(followers.proxyActorId, proxyActorId), eq(followers.actorId, actorId)))
			.get();
	}

	remove(proxyActorId: string, actorId: string): void {
		this.#db
			.delete(followers)
			.where(and(eq(followers.proxyActorId, proxyActorId), eq(followers.actorId, actorId)))
			.run();
	}

	// 元のFollowを取得できないUndo用
	removeByFollowActivity(actorId: string, followActivityId: string): void {
		this.#db
			.delete(followers)
			.where(and(eq(followers.actorId, actorId), eq(followers.followActivityId, followActivityId)))
			.run();
	}

	listByProxyActor(proxyActorId: string): Follower[] {
		return this.#db.select().from(followers).where(eq(followers.proxyActorId, proxyActorId)).orderBy(followers.createdAt).all();
	}

	listByActor(actorId: string): Follower[] {
		return this.#db.select().from(followers).where(eq(followers.actorId, actorId)).all();
	}

	countByProxyActor(proxyActorId: string): number {
		const row = this.#db.select({ value: count() }).from(followers).where(eq(followers.proxyActorId, proxyActorId)).get();
		return row?.value ?? 0;
	}
}
