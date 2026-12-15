import { randomUUID } from 'node:crypto';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import { mirroredLikes, proxyActors } from '../db/schema.ts';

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

	// 配送が必要な時のみ行を返却, 有効ないいねの記録済み時はnull
	start(like: NewMirroredLike, now: Temporal.Instant): MirroredLike | null {
		return this.#db.transaction(tx => {
			const existing = tx
				.select()
				.from(mirroredLikes)
				.where(and(eq(mirroredLikes.proxyActorId, like.proxyActorId), eq(mirroredLikes.twitterActionId, like.twitterActionId)))
				.get();
			if (existing?.unlikedAt === null) return null;
			if (existing !== undefined && existing.undoDeliveredAt === null) {
				// Undo未配送, 取り消し前の状態へ復帰
				const restored = tx
					.update(mirroredLikes)
					.set({ unlikedAt: null, updatedAt: now })
					.where(eq(mirroredLikes.id, existing.id))
					.returning()
					.all()[0];
				return restored?.status === 'pending' ? restored : null;
			}
			// Undo配送済みは新しいActivity IDで再作成
			if (existing !== undefined) tx.delete(mirroredLikes).where(eq(mirroredLikes.id, existing.id)).run();
			const inserted = tx
				.insert(mirroredLikes)
				.values({ ...like, id: randomUUID(), status: 'pending', createdAt: now, updatedAt: now })
				.returning()
				.all();
			return inserted[0] ?? null;
		});
	}

	markDelivered(id: string, now: Temporal.Instant): void {
		this.#db.update(mirroredLikes).set({ status: 'delivered', updatedAt: now }).where(eq(mirroredLikes.id, id)).run();
	}

	listPending(): MirroredLike[] {
		return this.#db
			.select()
			.from(mirroredLikes)
			.where(and(eq(mirroredLikes.status, 'pending'), isNull(mirroredLikes.unlikedAt)))
			.orderBy(mirroredLikes.createdAt)
			.all();
	}

	// 取り消し前のいいねといいねしたTwitterアカウント
	listActiveByTwitterAction(twitterActionId: string): { like: MirroredLike; twitterUserId: string }[] {
		return this.#db
			.select({ like: mirroredLikes, twitterUserId: proxyActors.twitterUserId })
			.from(mirroredLikes)
			.innerJoin(proxyActors, eq(proxyActors.id, mirroredLikes.proxyActorId))
			.where(and(eq(mirroredLikes.twitterActionId, twitterActionId), isNull(mirroredLikes.unlikedAt)))
			.all();
	}

	// 取り消し済みは未更新でundefined
	markUnliked(id: string, now: Temporal.Instant): MirroredLike | undefined {
		return this.#db
			.update(mirroredLikes)
			.set({ unlikedAt: now, updatedAt: now })
			.where(and(eq(mirroredLikes.id, id), isNull(mirroredLikes.unlikedAt)))
			.returning()
			.all()[0];
	}

	markUndoDelivered(id: string, now: Temporal.Instant): void {
		this.#db.update(mirroredLikes).set({ undoDeliveredAt: now, updatedAt: now }).where(eq(mirroredLikes.id, id)).run();
	}

	// Like配送済みかつUndo未配送
	listPendingUndos(): MirroredLike[] {
		return this.#db
			.select()
			.from(mirroredLikes)
			.where(and(eq(mirroredLikes.status, 'delivered'), isNotNull(mirroredLikes.unlikedAt), isNull(mirroredLikes.undoDeliveredAt)))
			.orderBy(mirroredLikes.unlikedAt)
			.all();
	}
}
