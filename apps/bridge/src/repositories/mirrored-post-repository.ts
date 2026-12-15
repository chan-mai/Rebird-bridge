import { randomUUID } from 'node:crypto';
import { and, desc, eq, exists, or } from 'drizzle-orm';
import { mirroredPostRecipients, mirroredPosts, proxyActors } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { MirroredPost } from '../entities/mirrored-post.ts';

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

	markDelivered(id: string, now: Temporal.Instant): void {
		this.#db.update(mirroredPosts).set({ status: 'delivered', updatedAt: now }).where(eq(mirroredPosts.id, id)).run();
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
		return this.#db.select().from(mirroredPosts).where(eq(mirroredPosts.status, 'pending')).orderBy(mirroredPosts.createdAt).all();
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
