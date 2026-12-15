import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNotNull, isNull, ne } from 'drizzle-orm';
import { twitterActions } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';

export type NewTwitterAction = Pick<
	TwitterAction,
	'userId' | 'kind' | 'twitterUserId' | 'fediverseObjectId' | 'targetTwitterPostId' | 'text'
>;

export class TwitterActionRepository {
	readonly #db: Db;

	constructor(db: Db) {
		this.#db = db;
	}

	// 再配送の重複時はnull
	start(action: NewTwitterAction, now: Temporal.Instant): TwitterAction | null {
		const inserted = this.#db
			.insert(twitterActions)
			.values({ ...action, id: randomUUID(), status: 'in_progress', createdAt: now, updatedAt: now })
			.onConflictDoNothing({ target: twitterActions.fediverseObjectId })
			.returning()
			.all();
		return inserted[0] ?? null;
	}

	// 更新と同時の削除要求の読取
	markSucceeded(id: string, result: { resultTwitterPostId?: string }, now: Temporal.Instant): TwitterAction | undefined {
		return this.#db
			.update(twitterActions)
			.set({ status: 'succeeded', error: null, updatedAt: now, ...result })
			.where(eq(twitterActions.id, id))
			.returning()
			.all()[0];
	}

	markFailed(id: string, error: string, now: Temporal.Instant, result: { resultTwitterPostId?: string } = {}): void {
		this.#db
			.update(twitterActions)
			.set({ status: 'failed', error, updatedAt: now, ...result })
			.where(eq(twitterActions.id, id))
			.run();
	}

	markUnknown(id: string, error: string, now: Temporal.Instant): void {
		this.#db.update(twitterActions).set({ status: 'unknown', error, updatedAt: now }).where(eq(twitterActions.id, id)).run();
	}

	markUndone(id: string, now: Temporal.Instant, error: string | null = null): void {
		this.#db.update(twitterActions).set({ status: 'undone', error, updatedAt: now }).where(eq(twitterActions.id, id)).run();
	}

	// 初回の要求時のみ記録, 以後はundefined
	requestDeletion(id: string, now: Temporal.Instant): TwitterAction | undefined {
		return this.#db
			.update(twitterActions)
			.set({ deleteRequestedAt: now, updatedAt: now })
			.where(and(eq(twitterActions.id, id), isNull(twitterActions.deleteRequestedAt)))
			.returning()
			.all()[0];
	}

	recordError(id: string, error: string, now: Temporal.Instant): void {
		this.#db.update(twitterActions).set({ error, updatedAt: now }).where(eq(twitterActions.id, id)).run();
	}

	markInterruptedAsUnknown(now: Temporal.Instant): number {
		const updated = this.#db
			.update(twitterActions)
			.set({ status: 'unknown', error: 'Interrupted while sending to Twitter', updatedAt: now })
			.where(eq(twitterActions.status, 'in_progress'))
			.returning({ id: twitterActions.id })
			.all();
		return updated.length;
	}

	findById(id: string): TwitterAction | undefined {
		return this.#db.select().from(twitterActions).where(eq(twitterActions.id, id)).get();
	}

	findByFediverseObjectId(fediverseObjectId: string): TwitterAction | undefined {
		return this.#db.select().from(twitterActions).where(eq(twitterActions.fediverseObjectId, fediverseObjectId)).get();
	}

	existsByResultPostId(twitterPostId: string): boolean {
		return (
			this.#db.select({ id: twitterActions.id }).from(twitterActions).where(eq(twitterActions.resultTwitterPostId, twitterPostId)).get() !==
			undefined
		);
	}

	// 取込時の同期ループ判定用
	listUnresolvedPosts(twitterUserId: string): TwitterAction[] {
		return this.#db
			.select()
			.from(twitterActions)
			.where(
				and(
					eq(twitterActions.twitterUserId, twitterUserId),
					inArray(twitterActions.kind, ['post', 'reply']),
					inArray(twitterActions.status, ['in_progress', 'unknown']),
				),
			)
			.orderBy(twitterActions.createdAt)
			.all();
	}

	// 返信といいねの取得対象, 新しい順
	listRecentPosted(since: Temporal.Instant, limit: number): TwitterAction[] {
		return this.#db
			.select()
			.from(twitterActions)
			.where(
				and(
					inArray(twitterActions.kind, ['post', 'reply']),
					eq(twitterActions.status, 'succeeded'),
					isNotNull(twitterActions.resultTwitterPostId),
					gte(twitterActions.createdAt, since),
				),
			)
			.orderBy(desc(twitterActions.createdAt))
			.limit(limit)
			.all();
	}

	// Fediverseから反映したいいねの判定
	existsSucceededLike(twitterUserId: string, targetTwitterPostId: string): boolean {
		const row = this.#db
			.select({ id: twitterActions.id })
			.from(twitterActions)
			.where(
				and(
					eq(twitterActions.twitterUserId, twitterUserId),
					eq(twitterActions.kind, 'like'),
					eq(twitterActions.targetTwitterPostId, targetTwitterPostId),
					eq(twitterActions.status, 'succeeded'),
				),
			)
			.get();
		return row !== undefined;
	}

	// 同じ投稿への別リアクションで反映済みか
	hasOtherActiveLike(like: Pick<TwitterAction, 'id' | 'userId' | 'targetTwitterPostId'>): boolean {
		if (like.targetTwitterPostId === null) return false;
		const row = this.#db
			.select({ id: twitterActions.id })
			.from(twitterActions)
			.where(
				and(
					eq(twitterActions.userId, like.userId),
					eq(twitterActions.kind, 'like'),
					eq(twitterActions.targetTwitterPostId, like.targetTwitterPostId),
					inArray(twitterActions.status, ['in_progress', 'succeeded']),
					ne(twitterActions.id, like.id),
				),
			)
			.get();
		return row !== undefined;
	}

	listRecentByUser(userId: string, limit: number): TwitterAction[] {
		return this.#db
			.select()
			.from(twitterActions)
			.where(eq(twitterActions.userId, userId))
			.orderBy(desc(twitterActions.createdAt))
			.limit(limit)
			.all();
	}
}
