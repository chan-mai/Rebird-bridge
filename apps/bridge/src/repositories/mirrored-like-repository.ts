import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { mirroredLikes } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { MirroredLike } from '../entities/mirrored-like.ts';

export type NewMirroredLike = Pick<
	MirroredLike,
	'proxyActorId' | 'twitterActionId' | 'targetObjectId' | 'targetActorId' | 'targetInboxUrl'
>;

export class MirroredLikeRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	// 記録済みのいいねはnull
	start(like: NewMirroredLike, now: Temporal.Instant): MirroredLike | null {
		const inserted = this.#db
			.insert(mirroredLikes)
			.values({ ...like, id: randomUUID(), status: 'pending', createdAt: now, updatedAt: now })
			.onConflictDoNothing({ target: [mirroredLikes.proxyActorId, mirroredLikes.twitterActionId] })
			.returning()
			.all();
		return inserted[0] ?? null;
	}

	markDelivered(id: string, now: Temporal.Instant): void {
		this.#db.update(mirroredLikes).set({ status: 'delivered', updatedAt: now }).where(eq(mirroredLikes.id, id)).run();
	}

	listPending(): MirroredLike[] {
		return this.#db.select().from(mirroredLikes).where(eq(mirroredLikes.status, 'pending')).orderBy(mirroredLikes.createdAt).all();
	}
}
