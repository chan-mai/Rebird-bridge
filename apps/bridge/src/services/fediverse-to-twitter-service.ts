import { createHash } from 'node:crypto';
import { getLogger } from '@logtape/logtape';
import { TwitterClientError } from '../clients/twitter/errors.ts';
import {
	attachmentSizeLimit,
	getEditSkipReason,
	getForwardSkipReason,
	getReplySkipReason,
	maxAttachmentSize,
	normalizeMediaType,
} from '../entities/fediverse-note.ts';
import { twitterStatusUrl } from '../entities/twitter-post.ts';
import { isSessionProblem, toSessionRef } from './twitter-account-service.ts';

import type { FediverseAccount } from '../entities/fediverse-account.ts';
import type {
	ForwardSkipReason,
	IncomingAttachment,
	IncomingNote,
	IncomingQuote,
	MirroredPostReference,
	ReplySkipReason,
} from '../entities/fediverse-note.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { FediverseMediaGateway } from './fediverse-media-gateway.ts';
import type { MediaUpload, NewTwitterPost, TwitterGateway } from './twitter-gateway.ts';

const logger = getLogger(['rebird', 'fediverse-to-twitter']);

export type FediverseToTwitterDependencies = {
	fediverseAccounts: FediverseAccountRepository;
	twitterAccounts: TwitterAccountRepository;
	twitterActions: TwitterActionRepository;
	mirroredPosts: MirroredPostRepository;
	proxyActors: ProxyActorRepository;
	twitter: Pick<TwitterGateway, 'createPost' | 'deletePost' | 'favoritePost' | 'unfavoritePost' | 'repostPost' | 'unrepostPost'>;
	media: FediverseMediaGateway;
	now: () => Temporal.Instant;
};

type IgnoredReason =
	| 'not_linked'
	| 'twitter_not_signed_in'
	| 'unknown_target'
	| 'protected_target'
	| 'not_sent'
	| 'edit_in_progress'
	| 'outdated'
	| 'unchanged'
	| ForwardSkipReason
	| ReplySkipReason;

export type ActionResult =
	| { outcome: 'ignored'; reason: IgnoredReason }
	| { outcome: 'duplicate' }
	| { outcome: 'recorded'; action: TwitterAction };

export type IncomingReaction = { activityId: string; actorId: string; target: MirroredPostReference };

// targetはBridgeの転送投稿の場合のみ
export type IncomingRepost = {
	activityId: string;
	actorId: string;
	objectId: string;
	target: MirroredPostReference | null;
	isPublic: boolean;
};

type PostContent = Pick<NewTwitterPost, 'text' | 'sensitive' | 'quotePostUrl'> & { attachments: IncomingAttachment[] };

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

		const content = this.#toContent(note);
		// 再配送の重複排除
		const action = twitterActions.start(
			{
				userId: account.userId,
				kind: targetTwitterPostId === null ? 'post' : 'reply',
				twitterUserId: twitterAccount.twitterUserId,
				fediverseObjectId: note.objectId,
				targetTwitterPostId,
				text: content.text,
				contentDigest: contentDigest(note),
			},
			now(),
		);
		if (action === null) return { outcome: 'duplicate' };
		const posted = await this.#post(twitterAccount, action, content, { inReplyToPostId: targetTwitterPostId, editOfPostId: null });
		// 送信中に受信したDeleteの反映
		if (posted !== undefined && posted.deleteRequestedAt !== null) await this.#deleteReply(posted);
		return { outcome: 'recorded', action: twitterActions.findById(action.id) ?? action };
	}

	// 送信済みの投稿と返信の編集, 編集できるのは送信時のTwitterアカウントのみ
	async handleNoteUpdate(note: IncomingNote, activityId: string): Promise<ActionResult> {
		const { twitterActions, now } = this.#deps;
		const target = this.#findEditTarget(note.objectId, note.actorId);
		if (target.outcome === 'ignored') return target;
		const { account, twitterAccount, original, sentPostId } = target;
		const skipReason = getEditSkipReason(note);
		if (skipReason !== null) return { outcome: 'ignored', reason: skipReason };
		const latestPostId = twitterActions.findLatestPostId(sentPostId);
		if (twitterActions.hasEditInProgress(latestPostId)) return { outcome: 'ignored', reason: 'edit_in_progress' };
		// 到着順が前後した古いUpdate
		if (note.updatedAt !== null && !twitterActions.claimFediverseUpdate(original.id, note.updatedAt)) {
			return { outcome: 'ignored', reason: 'outdated' };
		}
		const digest = contentDigest(note);
		// 投票数の更新などで本文と添付に変更のないUpdate
		if (twitterActions.findContentDigest(latestPostId) === digest) return { outcome: 'ignored', reason: 'unchanged' };

		const content = this.#toContent(note);
		const action = twitterActions.start(
			{
				userId: account.userId,
				kind: 'edit',
				twitterUserId: twitterAccount.twitterUserId,
				fediverseObjectId: activityId,
				targetTwitterPostId: latestPostId,
				text: content.text,
				contentDigest: digest,
			},
			now(),
		);
		if (action === null) return { outcome: 'duplicate' };
		await this.#post(twitterAccount, action, content, { inReplyToPostId: null, editOfPostId: latestPostId });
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
		const { mirroredPosts } = this.#deps;
		const linked = this.#findLinked(reaction.actorId);
		if (linked.outcome === 'ignored') return linked;
		if (mirroredPosts.find(reaction.target.proxyActorId, reaction.target.twitterPostId) === undefined) {
			return { outcome: 'ignored', reason: 'unknown_target' };
		}
		return this.#react(linked, 'like', reaction.activityId, reaction.target.twitterPostId);
	}

	async handleUndoReaction(activityId: string, actorId: string): Promise<void> {
		await this.#undoReaction('like', activityId, actorId);
	}

	// Bridgeの転送投稿とBridge経由の投稿のリポスト
	async handleRepost(repost: IncomingRepost): Promise<ActionResult> {
		const { mirroredPosts, twitterActions } = this.#deps;
		const linked = this.#findLinked(repost.actorId);
		if (linked.outcome === 'ignored') return linked;
		let targetTwitterPostId: string;
		if (repost.target !== null) {
			const mirrored = mirroredPosts.find(repost.target.proxyActorId, repost.target.twitterPostId);
			if (mirrored === undefined) return { outcome: 'ignored', reason: 'unknown_target' };
			// 鍵アカウントの投稿はTwitter上でリポスト不可
			if (mirrored.audience === 'limited') return { outcome: 'ignored', reason: 'protected_target' };
			targetTwitterPostId = mirrored.latestTwitterPostId ?? mirrored.twitterPostId;
		} else {
			const posted = twitterActions.findByFediverseObjectId(repost.objectId);
			if ((posted?.kind !== 'post' && posted?.kind !== 'reply') || posted.status !== 'succeeded' || posted.resultTwitterPostId === null) {
				return { outcome: 'ignored', reason: 'unknown_target' };
			}
			targetTwitterPostId = twitterActions.findLatestPostId(posted.resultTwitterPostId);
		}
		if (!repost.isPublic) return { outcome: 'ignored', reason: 'not_public' };
		return this.#react(linked, 'repost', repost.activityId, targetTwitterPostId);
	}

	async handleUndoRepost(activityId: string, actorId: string): Promise<void> {
		await this.#undoReaction('repost', activityId, actorId);
	}

	// 起動時専用, 送信中断分を結果不明へ
	recoverInterrupted(): number {
		return this.#deps.twitterActions.markInterruptedAsUnknown(this.#deps.now());
	}

	// 添付の外部参照を解決する前の判定用
	isEditTarget(objectId: string, actorId: string): boolean {
		return this.#findEditTarget(objectId, actorId).outcome === 'linked';
	}

	#findEditTarget(
		objectId: string,
		actorId: string,
	):
		| { outcome: 'linked'; account: FediverseAccount; twitterAccount: TwitterAccount; original: TwitterAction; sentPostId: string }
		| { outcome: 'ignored'; reason: IgnoredReason } {
		const linked = this.#findLinked(actorId);
		if (linked.outcome === 'ignored') return linked;
		const original = this.#deps.twitterActions.findByFediverseObjectId(objectId);
		if ((original?.kind !== 'post' && original?.kind !== 'reply') || original.userId !== linked.account.userId) {
			return { outcome: 'ignored', reason: 'unknown_target' };
		}
		if (original.status !== 'succeeded' || original.resultTwitterPostId === null) return { outcome: 'ignored', reason: 'not_sent' };
		if (original.twitterUserId !== linked.twitterAccount.twitterUserId) return { outcome: 'ignored', reason: 'twitter_not_signed_in' };
		return { ...linked, original, sentPostId: original.resultTwitterPostId };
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

	// 同じ投稿への複数のいいねとリポストは各1回の送信
	async #react(
		linked: { account: FediverseAccount; twitterAccount: TwitterAccount },
		kind: 'like' | 'repost',
		activityId: string,
		targetTwitterPostId: string,
	): Promise<ActionResult> {
		const { twitterActions, twitter, now } = this.#deps;
		const action = twitterActions.start(
			{
				userId: linked.account.userId,
				kind,
				twitterUserId: linked.twitterAccount.twitterUserId,
				fediverseObjectId: activityId,
				targetTwitterPostId,
				text: null,
			},
			now(),
		);
		if (action === null) return { outcome: 'duplicate' };
		if (twitterActions.hasOtherActiveReaction(action)) {
			twitterActions.markSucceeded(action.id, {}, now());
		} else {
			await this.#run(linked.twitterAccount, action, async ref => {
				await (kind === 'like' ? twitter.favoritePost(ref, targetTwitterPostId) : twitter.repostPost(ref, targetTwitterPostId));
				return {};
			});
		}
		return { outcome: 'recorded', action: twitterActions.findById(action.id) ?? action };
	}

	async #undoReaction(kind: 'like' | 'repost', activityId: string, actorId: string): Promise<void> {
		const { twitterActions, twitter, now } = this.#deps;
		const linked = this.#findLinked(actorId);
		if (linked.outcome === 'ignored') return;
		const action = twitterActions.findByFediverseObjectId(activityId);
		// 取消は本人のリアクションのみ
		if (
			action?.kind !== kind ||
			action.userId !== linked.account.userId ||
			action.status !== 'succeeded' ||
			action.targetTwitterPostId === null
		) {
			return;
		}
		// 送信時と別のTwitterアカウントでの取消防止
		if (action.twitterUserId !== linked.twitterAccount.twitterUserId) {
			twitterActions.markUndone(action.id, now(), `Could not remove the ${kind}: the Twitter account that sent it is not signed in`);
			return;
		}
		twitterActions.markUndone(action.id, now());
		if (twitterActions.hasOtherActiveReaction(action)) return;
		const ref = toSessionRef(linked.twitterAccount);
		try {
			await (kind === 'like'
				? twitter.unfavoritePost(ref, action.targetTwitterPostId)
				: twitter.unrepostPost(ref, action.targetTwitterPostId));
		} catch (error) {
			this.#handleSessionProblem(linked.twitterAccount, error);
			twitterActions.markUndone(action.id, now(), `Could not remove the ${kind}: ${describeError(error)}`);
			logger.warn('Failed to remove {kind} {actionId}: {error}', { kind, actionId: action.id, error });
		}
	}

	// 引用先がTwitter上に存在しない時は本文末尾へURL
	#toContent(note: IncomingNote): PostContent {
		const quote = this.#resolveQuote(note.quote);
		const appendUrl = quote !== null && !quote.attachable && !note.text.includes(quote.url);
		return {
			text: appendUrl ? [note.text, quote.url].filter(part => part !== '').join('\n\n') : note.text,
			attachments: note.attachments,
			sensitive: note.sensitive,
			quotePostUrl: quote?.attachable === true ? quote.url : null,
		};
	}

	#resolveQuote(quote: IncomingQuote | null): { url: string; attachable: boolean } | null {
		const { mirroredPosts, proxyActors, twitterActions, twitterAccounts } = this.#deps;
		if (quote === null) return null;
		if (quote.mirrored !== null) {
			const mirrored = mirroredPosts.find(quote.mirrored.proxyActorId, quote.mirrored.twitterPostId);
			if (mirrored !== undefined) {
				const screenName = proxyActors.findById(mirrored.proxyActorId)?.username ?? null;
				const url = twitterStatusUrl(screenName, mirrored.latestTwitterPostId ?? mirrored.twitterPostId);
				// 鍵アカウントの投稿は引用不可
				return { url, attachable: mirrored.audience === 'public' };
			}
		}
		const posted = twitterActions.findByFediverseObjectId(quote.objectId);
		if ((posted?.kind === 'post' || posted?.kind === 'reply') && posted.status === 'succeeded' && posted.resultTwitterPostId !== null) {
			const author = twitterAccounts.findByUserId(posted.userId);
			const screenName = author?.twitterUserId === posted.twitterUserId ? author.screenName : null;
			return { url: twitterStatusUrl(screenName, twitterActions.findLatestPostId(posted.resultTwitterPostId)), attachable: true };
		}
		return { url: quote.objectId, attachable: false };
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
			await twitter.deletePost(toSessionRef(twitterAccount), twitterActions.findLatestPostId(action.resultTwitterPostId));
		} catch (error) {
			this.#handleSessionProblem(twitterAccount, error);
			twitterActions.recordError(action.id, `Could not delete the reply: ${describeError(error)}`, now());
			logger.warn('Failed to delete reply {actionId}: {error}', { actionId: action.id, error });
			return;
		}
		twitterActions.markUndone(action.id, now());
	}

	// 添付の取得失敗時はTwitterへ未送信のまま失敗
	async #post(
		twitterAccount: TwitterAccount,
		action: TwitterAction,
		content: PostContent,
		target: Pick<NewTwitterPost, 'inReplyToPostId' | 'editOfPostId'>,
	): Promise<TwitterAction | undefined> {
		let media: MediaUpload[];
		try {
			media = await this.#download(content.attachments);
		} catch (error) {
			this.#deps.twitterActions.markFailed(action.id, `Could not download the attachments: ${describeError(error)}`, this.#deps.now());
			return undefined;
		}
		return this.#run(twitterAccount, action, async ref => {
			const created = await this.#deps.twitter.createPost(ref, {
				text: content.text,
				sensitive: content.sensitive,
				quotePostUrl: content.quotePostUrl,
				media,
				...target,
			});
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

	async #download(attachments: readonly IncomingAttachment[]): Promise<MediaUpload[]> {
		const uploads: MediaUpload[] = [];
		for (const attachment of attachments) {
			const declaredLimit = attachment.mediaType === null ? maxAttachmentSize : attachmentSizeLimit(attachment.mediaType);
			if (declaredLimit === undefined) throw new Error(`Unsupported media type ${attachment.mediaType ?? 'unknown'}`);
			const downloaded = await this.#deps.media.download(attachment.url, declaredLimit);
			const mediaType = normalizeMediaType(attachment.mediaType ?? downloaded.mediaType ?? '');
			const limit = attachmentSizeLimit(mediaType);
			if (limit === undefined) throw new Error(`Unsupported media type ${mediaType === '' ? 'unknown' : mediaType}`);
			if (downloaded.data.byteLength > limit) throw new Error(`${attachment.url} exceeds the size limit of ${limit} bytes`);
			uploads.push({ data: downloaded.data, mediaType, description: attachment.description });
		}
		return uploads;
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

// Updateで変化しうる送信内容
function contentDigest(note: IncomingNote): string {
	const content = {
		text: note.text,
		attachments: note.attachments.map(attachment => [attachment.url, attachment.description]),
		sensitive: note.sensitive,
		quote: note.quote?.objectId ?? null,
	};
	return createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

function describeError(error: unknown): string {
	if (error instanceof TwitterClientError) return `${error.kind}: ${error.message}`;
	return error instanceof Error ? error.message : String(error);
}
