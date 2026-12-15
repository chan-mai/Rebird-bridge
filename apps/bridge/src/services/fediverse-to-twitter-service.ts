import { getLogger } from '@logtape/logtape';
import { TwitterClientError } from '../clients/twitter/errors.ts';
import { getForwardSkipReason, getReplySkipReason } from '../entities/fediverse-note.ts';
import { isSessionProblem, toSessionRef } from './twitter-account-service.ts';

import type { FediverseAccount } from '../entities/fediverse-account.ts';
import type { ForwardSkipReason, IncomingNote, MirroredPostReference, ReplySkipReason } from '../entities/fediverse-note.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { TwitterGateway } from './twitter-gateway.ts';

const logger = getLogger(['rebird', 'fediverse-to-twitter']);

export type FediverseToTwitterDependencies = {
	fediverseAccounts: FediverseAccountRepository;
	twitterAccounts: TwitterAccountRepository;
	twitterActions: TwitterActionRepository;
	mirroredPosts: MirroredPostRepository;
	twitter: Pick<TwitterGateway, 'createPost' | 'deletePost' | 'favoritePost' | 'unfavoritePost'>;
	now: () => Temporal.Instant;
};

type IgnoredReason = 'not_linked' | 'twitter_not_signed_in' | 'unknown_target' | ForwardSkipReason | ReplySkipReason;

export type ActionResult =
	| { outcome: 'ignored'; reason: IgnoredReason }
	| { outcome: 'duplicate' }
	| { outcome: 'recorded'; action: TwitterAction };

export type IncomingReaction = { activityId: string; actorId: string; target: MirroredPostReference };

export class FediverseToTwitterService {
	readonly #deps: FediverseToTwitterDependencies;

	constructor(deps: FediverseToTwitterDependencies) {
		this.#deps = deps;
	}

	// 転送投稿への返信は常に送信, 通常投稿は転送有効時のみ
	async handleNote(note: IncomingNote): Promise<ActionResult> {
		const { mirroredPosts, twitterActions, now } = this.#deps;
		const linked = this.#findLinked(note.actorId);
		if (linked.outcome === 'ignored') return linked;
		const { account, twitterAccount } = linked;

		let targetTwitterPostId: string | null = null;
		if (note.replyTarget !== null) {
			if (mirroredPosts.find(note.replyTarget.proxyActorId, note.replyTarget.twitterPostId) === undefined) {
				return { outcome: 'ignored', reason: 'unknown_target' };
			}
			const skipReason = getReplySkipReason(note);
			if (skipReason !== null) return { outcome: 'ignored', reason: skipReason };
			targetTwitterPostId = note.replyTarget.twitterPostId;
		} else {
			const skipReason = getForwardSkipReason(note, account);
			if (skipReason !== null) return { outcome: 'ignored', reason: skipReason };
		}

		// 再配送の重複排除
		const action = twitterActions.start(
			{
				userId: account.userId,
				kind: targetTwitterPostId === null ? 'post' : 'reply',
				twitterUserId: twitterAccount.twitterUserId,
				fediverseObjectId: note.objectId,
				targetTwitterPostId,
				text: note.text,
			},
			now(),
		);
		if (action === null) return { outcome: 'duplicate' };
		const posted = await this.#post(twitterAccount, action, note.text, targetTwitterPostId);
		// 送信中に受信したDeleteの反映
		if (posted !== undefined && posted.deleteRequestedAt !== null) await this.#deleteReply(posted);
		return { outcome: 'recorded', action: twitterActions.findById(action.id) ?? action };
	}

	// 本人の返信のDeleteのみ反映
	async handleDelete(objectId: string, actorId: string): Promise<void> {
		const { fediverseAccounts, twitterActions, now } = this.#deps;
		const account = fediverseAccounts.findVerifiedByActorId(actorId);
		if (account === undefined) return;
		const action = twitterActions.findByFediverseObjectId(objectId);
		if (action?.kind !== 'reply' || action.userId !== account.userId) return;
		const requested = twitterActions.requestDeletion(action.id, now());
		// 再配送時と送信中はスキップ
		if (requested === undefined || requested.status === 'in_progress') return;
		await this.#deleteReply(requested);
	}

	// 絵文字リアクション含めいいねとして送信
	async handleReaction(reaction: IncomingReaction): Promise<ActionResult> {
		const { mirroredPosts, twitterActions, now } = this.#deps;
		const linked = this.#findLinked(reaction.actorId);
		if (linked.outcome === 'ignored') return linked;
		const { account, twitterAccount } = linked;
		if (mirroredPosts.find(reaction.target.proxyActorId, reaction.target.twitterPostId) === undefined) {
			return { outcome: 'ignored', reason: 'unknown_target' };
		}

		const action = twitterActions.start(
			{
				userId: account.userId,
				kind: 'like',
				twitterUserId: twitterAccount.twitterUserId,
				fediverseObjectId: reaction.activityId,
				targetTwitterPostId: reaction.target.twitterPostId,
				text: null,
			},
			now(),
		);
		if (action === null) return { outcome: 'duplicate' };
		// 同じ投稿への複数リアクションは1回のいいね
		if (twitterActions.hasOtherActiveLike(action)) {
			twitterActions.markSucceeded(action.id, {}, now());
		} else {
			await this.#run(twitterAccount, action, async ref => {
				await this.#deps.twitter.favoritePost(ref, reaction.target.twitterPostId);
				return {};
			});
		}
		return { outcome: 'recorded', action: twitterActions.findById(action.id) ?? action };
	}

	async handleUndoReaction(activityId: string, actorId: string): Promise<void> {
		const { twitterActions, twitter, now } = this.#deps;
		const linked = this.#findLinked(actorId);
		if (linked.outcome === 'ignored') return;
		const action = twitterActions.findByFediverseObjectId(activityId);
		// 取消は本人のリアクションのみ
		if (
			action?.kind !== 'like' ||
			action.userId !== linked.account.userId ||
			action.status !== 'succeeded' ||
			action.targetTwitterPostId === null
		) {
			return;
		}
		twitterActions.markUndone(action.id, now());
		if (twitterActions.hasOtherActiveLike(action)) return;
		try {
			await twitter.unfavoritePost(toSessionRef(linked.twitterAccount), action.targetTwitterPostId);
		} catch (error) {
			this.#handleSessionProblem(linked.twitterAccount, error);
			twitterActions.markUndone(action.id, now(), `Could not remove the like: ${describeError(error)}`);
			logger.warn('Failed to remove like {actionId}: {error}', { actionId: action.id, error });
		}
	}

	// 起動時専用, 送信中断分を結果不明へ
	recoverInterrupted(): number {
		return this.#deps.twitterActions.markInterruptedAsUnknown(this.#deps.now());
	}

	#findLinked(
		actorId: string,
	): { outcome: 'linked'; account: FediverseAccount; twitterAccount: TwitterAccount } | { outcome: 'ignored'; reason: IgnoredReason } {
		const account = this.#deps.fediverseAccounts.findVerifiedByActorId(actorId);
		if (account === undefined) return { outcome: 'ignored', reason: 'not_linked' };
		const twitterAccount = this.#deps.twitterAccounts.findByUserId(account.userId);
		if (twitterAccount?.status !== 'active') return { outcome: 'ignored', reason: 'twitter_not_signed_in' };
		return { outcome: 'linked', account, twitterAccount };
	}

	async #deleteReply(action: TwitterAction): Promise<void> {
		const { twitterAccounts, twitterActions, twitter, now } = this.#deps;
		if (action.status !== 'succeeded' || action.resultTwitterPostId === null) {
			if (action.status === 'unknown') {
				logger.warn('Reply {actionId} was deleted on the fediverse but its Twitter post is unknown', { actionId: action.id });
			}
			return;
		}
		const twitterAccount = twitterAccounts.findByUserId(action.userId);
		// 送信時と別アカウントでの削除防止
		if (twitterAccount?.status !== 'active' || twitterAccount.twitterUserId !== action.twitterUserId) {
			twitterActions.recordError(action.id, 'Could not delete the reply: the Twitter account that sent it is not signed in', now());
			return;
		}
		try {
			await twitter.deletePost(toSessionRef(twitterAccount), action.resultTwitterPostId);
		} catch (error) {
			this.#handleSessionProblem(twitterAccount, error);
			twitterActions.recordError(action.id, `Could not delete the reply: ${describeError(error)}`, now());
			logger.warn('Failed to delete reply {actionId}: {error}', { actionId: action.id, error });
			return;
		}
		twitterActions.markUndone(action.id, now());
	}

	async #post(
		twitterAccount: TwitterAccount,
		action: TwitterAction,
		text: string,
		inReplyToPostId: string | null,
	): Promise<TwitterAction | undefined> {
		return this.#run(twitterAccount, action, async ref => {
			const created = await this.#deps.twitter.createPost(ref, { text, inReplyToPostId });
			if (created.authorId !== twitterAccount.twitterUserId) {
				this.#deps.twitterAccounts.markExpired(
					twitterAccount.id,
					`Posted as an unexpected account (${created.authorId})`,
					this.#deps.now(),
				);
				logger.error('Post {twitterPostId} was created by an unexpected account', { twitterPostId: created.id });
				return { failure: 'Posted as an unexpected account; sign in again', resultTwitterPostId: created.id };
			}
			return { resultTwitterPostId: created.id };
		});
	}

	// 結果不明時の再送なし, 成功時は更新後の行
	async #run(
		twitterAccount: TwitterAccount,
		action: TwitterAction,
		send: (ref: ReturnType<typeof toSessionRef>) => Promise<{ resultTwitterPostId?: string; failure?: string }>,
	): Promise<TwitterAction | undefined> {
		const { twitterActions, now } = this.#deps;
		let result: Awaited<ReturnType<typeof send>>;
		try {
			result = await send(toSessionRef(twitterAccount));
		} catch (error) {
			this.#handleSessionProblem(twitterAccount, error);
			if (error instanceof TwitterClientError && error.kind !== 'outcome_unknown') {
				twitterActions.markFailed(action.id, describeError(error), now());
			} else {
				twitterActions.markUnknown(action.id, describeError(error), now());
				logger.warn('Outcome of Twitter action {actionId} is unknown; it will not be retried', { actionId: action.id });
			}
			return undefined;
		}
		const resultPostId = result.resultTwitterPostId === undefined ? {} : { resultTwitterPostId: result.resultTwitterPostId };
		if (result.failure !== undefined) {
			twitterActions.markFailed(action.id, result.failure, now(), resultPostId);
			return undefined;
		}
		return twitterActions.markSucceeded(action.id, resultPostId, now());
	}

	#handleSessionProblem(twitterAccount: TwitterAccount, error: unknown): void {
		if (isSessionProblem(error)) {
			this.#deps.twitterAccounts.markExpired(twitterAccount.id, error.message, this.#deps.now());
		}
	}
}

function describeError(error: unknown): string {
	if (error instanceof TwitterClientError) return `${error.kind}: ${error.message}`;
	return error instanceof Error ? error.message : String(error);
}
