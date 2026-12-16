import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or } from 'drizzle-orm';
import { twitterActions } from '../db/schema.ts';

import type { Db } from '../db/client.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';

export type NewTwitterAction = Pick<
	TwitterAction,
	'userId' | 'kind' | 'twitterUserId' | 'fediverseObjectId' | 'targetTwitterPostId' | 'text'
> &
	Partial<Pick<TwitterAction, 'contentDigest'>>;

type ReactionKind = Extract<TwitterAction['kind'], 'like' | 'repost'>;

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
					inArray(twitterActions.kind, ['post', 'reply', 'edit', 'repost']),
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

	// Fediverseから反映したいいねとリポストの判定, リポストは送信中と結果不明を含む
	existsReflectedReaction(kind: ReactionKind, twitterUserId: string, targetTwitterPostIds: readonly string[]): boolean {
		const statuses: TwitterAction['status'][] = kind === 'like' ? ['succeeded'] : ['in_progress', 'succeeded', 'unknown'];
		const row = this.#db
			.select({ id: twitterActions.id })
			.from(twitterActions)
			.where(
				and(
					eq(twitterActions.twitterUserId, twitterUserId),
					eq(twitterActions.kind, kind),
					inArray(twitterActions.targetTwitterPostId, [...targetTwitterPostIds]),
					inArray(twitterActions.status, statuses),
				),
			)
			.get();
		return row !== undefined;
	}

	// 同じTwitterアカウントから同じ投稿への同種の別リアクションで反映済みか
	hasOtherActiveReaction(reaction: Pick<TwitterAction, 'id' | 'userId' | 'twitterUserId' | 'kind' | 'targetTwitterPostId'>): boolean {
		if (reaction.targetTwitterPostId === null) return false;
		const row = this.#db
			.select({ id: twitterActions.id })
			.from(twitterActions)
			.where(
				and(
					eq(twitterActions.userId, reaction.userId),
					eq(twitterActions.twitterUserId, reaction.twitterUserId),
					eq(twitterActions.kind, reaction.kind),
					eq(twitterActions.targetTwitterPostId, reaction.targetTwitterPostId),
					inArray(twitterActions.status, ['in_progress', 'succeeded']),
					ne(twitterActions.id, reaction.id),
				),
			)
			.get();
		return row !== undefined;
	}

	// Fediverseから送信した通常投稿と返信, 編集後の版はFediverse上の元の投稿
	findPostedByResultPostId(twitterPostId: string): TwitterAction | undefined {
		const visited = new Set<string>();
		let current = twitterPostId;
		while (!visited.has(current)) {
			visited.add(current);
			const action = this.#db
				.select()
				.from(twitterActions)
				.where(
					and(
						eq(twitterActions.resultTwitterPostId, current),
						inArray(twitterActions.kind, ['post', 'reply', 'edit']),
						eq(twitterActions.status, 'succeeded'),
					),
				)
				.get();
			if (action === undefined) return undefined;
			if (action.kind !== 'edit') return action;
			if (action.targetTwitterPostId === null) return undefined;
			current = action.targetTwitterPostId;
		}
		return undefined;
	}

	// 編集をたどった最新版のID
	findLatestPostId(resultTwitterPostId: string): string {
		return this.listVersionIds(resultTwitterPostId).at(-1) ?? resultTwitterPostId;
	}

	// 初版から最新版までのID
	listVersionIds(resultTwitterPostId: string): string[] {
		const versions: string[] = [];
		let current = resultTwitterPostId;
		while (!versions.includes(current)) {
			versions.push(current);
			const edit = this.#db
				.select({ resultTwitterPostId: twitterActions.resultTwitterPostId })
				.from(twitterActions)
				.where(
					and(
						eq(twitterActions.kind, 'edit'),
						eq(twitterActions.targetTwitterPostId, current),
						eq(twitterActions.status, 'succeeded'),
						isNotNull(twitterActions.resultTwitterPostId),
					),
				)
				.orderBy(desc(twitterActions.createdAt))
				.get();
			if (edit?.resultTwitterPostId == null) break;
			current = edit.resultTwitterPostId;
		}
		return versions;
	}

	// 反映済みより新しいFediverse上の更新時刻の時のみ記録, 古い更新はfalse
	claimFediverseUpdate(id: string, updatedAt: Temporal.Instant): boolean {
		const updated = this.#db
			.update(twitterActions)
			.set({ fediverseUpdatedAt: updatedAt })
			.where(
				and(eq(twitterActions.id, id), or(isNull(twitterActions.fediverseUpdatedAt), lt(twitterActions.fediverseUpdatedAt, updatedAt))),
			)
			.returning({ id: twitterActions.id })
			.all();
		return updated.length > 0;
	}

	// 最新版への送信中の編集
	hasEditInProgress(targetTwitterPostId: string): boolean {
		const row = this.#db
			.select({ id: twitterActions.id })
			.from(twitterActions)
			.where(
				and(
					eq(twitterActions.kind, 'edit'),
					eq(twitterActions.targetTwitterPostId, targetTwitterPostId),
					inArray(twitterActions.status, ['in_progress', 'unknown']),
				),
			)
			.get();
		return row !== undefined;
	}

	// 最新版の送信内容
	findContentDigest(resultTwitterPostId: string): string | null {
		const row = this.#db
			.select({ contentDigest: twitterActions.contentDigest })
			.from(twitterActions)
			.where(and(eq(twitterActions.resultTwitterPostId, resultTwitterPostId), eq(twitterActions.status, 'succeeded')))
			.get();
		return row?.contentDigest ?? null;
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
