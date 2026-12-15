import { randomUUID } from 'node:crypto';
import { and, desc, eq, exists, gte, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { mirroredPostDeliveryTargets, mirroredPostRecipients, mirroredPosts, proxyActors } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { DeliveryTarget, MirroredPost } from '../entities/mirrored-post.ts';

export type NewMirroredPost = Pick<MirroredPost, 'proxyActorId' | 'twitterPostId' | 'text' | 'publishedAt' | 'audience'>;

export type NewMirroredReply = Pick<MirroredPost, 'proxyActorId' | 'twitterPostId' | 'text' | 'publishedAt'> & {
	replyToObjectId: string;
	replyToActorId: string;
	replyToActorHandle: string;
	replyToInboxUrl: string;
};

export class MirroredPostRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	// 再起動時の重複配信防止
	// recipientsはlimited時の宛先アクターID
	startAndAdvanceCursor(post: NewMirroredPost, recipients: readonly string[], now: Temporal.Instant): MirroredPost | null {
		return this.#db.transaction(tx => {
			const [inserted] = tx
				.insert(mirroredPosts)
				.values({ ...post, id: randomUUID(), status: 'pending', createdAt: now, updatedAt: now })
				.onConflictDoNothing({ target: mirroredPosts.twitterPostId })
				.returning()
				.all();
			if (inserted !== undefined && post.audience === 'limited' && recipients.length > 0) {
				tx.insert(mirroredPostRecipients)
					.values(recipients.map(actorId => ({ mirroredPostId: inserted.id, actorId })))
					.onConflictDoNothing()
					.run();
			}
			tx.update(proxyActors).set({ twitterCursor: post.twitterPostId }).where(eq(proxyActors.id, post.proxyActorId)).run();
			return inserted ?? null;
		});
	}

	// 購読外のProxy Actor含め作成, 取得位置は更新対象外
	startReply(post: NewMirroredReply, now: Temporal.Instant): MirroredPost | null {
		const inserted = this.#db
			.insert(mirroredPosts)
			.values({ ...post, audience: 'public', id: randomUUID(), status: 'pending', createdAt: now, updatedAt: now })
			.onConflictDoNothing({ target: mirroredPosts.twitterPostId })
			.returning()
			.all();
		return inserted[0] ?? null;
	}

	listRecipients(mirroredPostId: string): string[] {
		return this.#db
			.select({ actorId: mirroredPostRecipients.actorId })
			.from(mirroredPostRecipients)
			.where(eq(mirroredPostRecipients.mirroredPostId, mirroredPostId))
			.all()
			.map(row => row.actorId);
	}

	// targetsはDelete送信用のCreate配送先
	markDelivered(id: string, now: Temporal.Instant, targets: readonly DeliveryTarget[] = []): void {
		this.#db.transaction(tx => {
			tx.update(mirroredPosts).set({ status: 'delivered', updatedAt: now }).where(eq(mirroredPosts.id, id)).run();
			if (targets.length === 0) return;
			tx.insert(mirroredPostDeliveryTargets)
				.values(targets.map(target => ({ ...target, mirroredPostId: id })))
				.onConflictDoNothing()
				.run();
		});
	}

	listDeliveryTargets(mirroredPostId: string): DeliveryTarget[] {
		return this.#db
			.select({
				actorId: mirroredPostDeliveryTargets.actorId,
				inboxUrl: mirroredPostDeliveryTargets.inboxUrl,
				sharedInboxUrl: mirroredPostDeliveryTargets.sharedInboxUrl,
			})
			.from(mirroredPostDeliveryTargets)
			.where(eq(mirroredPostDeliveryTargets.mirroredPostId, mirroredPostId))
			.all();
	}

	// 保持期限切れの配送先を削除
	purgeDeliveryTargets(createdBefore: Temporal.Instant): void {
		const expired = this.#db.select({ id: mirroredPosts.id }).from(mirroredPosts).where(lt(mirroredPosts.createdAt, createdBefore));
		this.#db.delete(mirroredPostDeliveryTargets).where(inArray(mirroredPostDeliveryTargets.mirroredPostId, expired)).run();
	}

	markExistenceChecked(id: string, now: Temporal.Instant): void {
		this.#db.update(mirroredPosts).set({ existenceCheckedAt: now, updatedAt: now }).where(eq(mirroredPosts.id, id)).run();
	}

	find(proxyActorId: string, twitterPostId: string): MirroredPost | undefined {
		return this.#db
			.select()
			.from(mirroredPosts)
			.where(and(eq(mirroredPosts.proxyActorId, proxyActorId), eq(mirroredPosts.twitterPostId, twitterPostId)))
			.get();
	}

	existsByTwitterPostId(twitterPostId: string): boolean {
		return (
			this.#db.select({ id: mirroredPosts.id }).from(mirroredPosts).where(eq(mirroredPosts.twitterPostId, twitterPostId)).get() !==
			undefined
		);
	}

	listPending(): MirroredPost[] {
		return this.#db
			.select()
			.from(mirroredPosts)
			.where(and(eq(mirroredPosts.status, 'pending'), isNull(mirroredPosts.deletedAt)))
			.orderBy(mirroredPosts.createdAt)
			.all();
	}

	// 削除確認対象の通常投稿, 新しい順
	listDeletionCandidates(proxyActorId: string, publishedSince: Temporal.Instant): MirroredPost[] {
		return this.#db
			.select()
			.from(mirroredPosts)
			.where(
				and(
					eq(mirroredPosts.proxyActorId, proxyActorId),
					isNull(mirroredPosts.replyToObjectId),
					isNull(mirroredPosts.deletedAt),
					gte(mirroredPosts.publishedAt, publishedSince),
				),
			)
			.orderBy(desc(mirroredPosts.publishedAt))
			.all();
	}

	// 未削除の返信, 新しい順
	listRepliesTo(replyToObjectId: string): MirroredPost[] {
		return this.#db
			.select()
			.from(mirroredPosts)
			.where(and(eq(mirroredPosts.replyToObjectId, replyToObjectId), isNull(mirroredPosts.deletedAt)))
			.orderBy(desc(mirroredPosts.publishedAt))
			.all();
	}

	// 初回の不在確認時刻のみ記録
	markDeletionSuspected(id: string, now: Temporal.Instant): void {
		this.#db
			.update(mirroredPosts)
			.set({ deletionSuspectedAt: now, updatedAt: now })
			.where(and(eq(mirroredPosts.id, id), isNull(mirroredPosts.deletionSuspectedAt)))
			.run();
	}

	clearDeletionSuspicion(id: string, now: Temporal.Instant): void {
		this.#db.update(mirroredPosts).set({ deletionSuspectedAt: null, updatedAt: now }).where(eq(mirroredPosts.id, id)).run();
	}

	// 削除済みは未更新でundefined
	markDeleted(id: string, now: Temporal.Instant): MirroredPost | undefined {
		return this.#db
			.update(mirroredPosts)
			.set({ deletedAt: now, updatedAt: now })
			.where(and(eq(mirroredPosts.id, id), isNull(mirroredPosts.deletedAt)))
			.returning()
			.all()[0];
	}

	markDeletionDelivered(id: string, now: Temporal.Instant): void {
		this.#db.transaction(tx => {
			tx.update(mirroredPosts).set({ deletionDeliveredAt: now, updatedAt: now }).where(eq(mirroredPosts.id, id)).run();
			tx.delete(mirroredPostDeliveryTargets).where(eq(mirroredPostDeliveryTargets.mirroredPostId, id)).run();
		});
	}

	// Create配送済みかつDelete未配送
	listPendingDeletions(): MirroredPost[] {
		return this.#db
			.select()
			.from(mirroredPosts)
			.where(and(eq(mirroredPosts.status, 'delivered'), isNotNull(mirroredPosts.deletedAt), isNull(mirroredPosts.deletionDeliveredAt)))
			.orderBy(mirroredPosts.deletedAt)
			.all();
	}

	// limited投稿は宛先に含まれるアクターのみ
	listRecentVisibleTo(proxyActorId: string, actorId: string | null, limit: number): MirroredPost[] {
		const visible =
			actorId === null
				? eq(mirroredPosts.audience, 'public')
				: or(
						eq(mirroredPosts.audience, 'public'),
						exists(
							this.#db
								.select({ actorId: mirroredPostRecipients.actorId })
								.from(mirroredPostRecipients)
								.where(and(eq(mirroredPostRecipients.mirroredPostId, mirroredPosts.id), eq(mirroredPostRecipients.actorId, actorId))),
						),
					);
		return this.#db
			.select()
			.from(mirroredPosts)
			.where(and(eq(mirroredPosts.proxyActorId, proxyActorId), visible))
			.orderBy(desc(mirroredPosts.createdAt))
			.limit(limit)
			.all();
	}
}
