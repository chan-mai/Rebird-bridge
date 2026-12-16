import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { mirroredReposts } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { MirroredRepost } from '../entities/mirrored-post.ts';

export type NewMirroredRepost = Pick<MirroredRepost, 'proxyActorId' | 'twitterPostId' | 'objectId' | 'audience' | 'recipients'> &
	Partial<Pick<MirroredRepost, 'notifyActorId' | 'notifyInboxUrl'>> & { status: 'pending' | 'skipped' };

export class MirroredRepostRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	// 記録済みのリポストはnull
	start(repost: NewMirroredRepost, now: Temporal.Instant): MirroredRepost | null {
		const inserted = this.#db
			.insert(mirroredReposts)
			.values({ ...repost, id: randomUUID(), createdAt: now, updatedAt: now })
			.onConflictDoNothing({ target: [mirroredReposts.proxyActorId, mirroredReposts.twitterPostId] })
			.returning()
			.all();
		return inserted[0] ?? null;
	}

	exists(proxyActorId: string, twitterPostId: string): boolean {
		return (
			this.#db
				.select({ id: mirroredReposts.id })
				.from(mirroredReposts)
				.where(and(eq(mirroredReposts.proxyActorId, proxyActorId), eq(mirroredReposts.twitterPostId, twitterPostId)))
				.get() !== undefined
		);
	}

	markDelivered(id: string, now: Temporal.Instant): void {
		this.#db.update(mirroredReposts).set({ status: 'delivered', updatedAt: now }).where(eq(mirroredReposts.id, id)).run();
	}

	listPending(): MirroredRepost[] {
		return this.#db.select().from(mirroredReposts).where(eq(mirroredReposts.status, 'pending')).orderBy(mirroredReposts.createdAt).all();
	}
}
