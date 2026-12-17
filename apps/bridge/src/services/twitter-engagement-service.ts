import { getLogger } from '@logtape/logtape';
import { isRateLimitActive, TwitterClientError } from '../clients/twitter/errors.ts';
import { compareTwitterPostIds, hasContent, stripReplyMentions, twitterPostIdInstant } from '../entities/twitter-post.ts';
import { snapshotDeliveryTargets } from './mirrored-post-deletion-service.ts';
import { isSessionProblem, toSessionRef } from './twitter-account-service.ts';

import type { FediverseAccount } from '../entities/fediverse-account.ts';
import type { MirroredLike } from '../entities/mirrored-like.ts';
import type { MirroredPost, MirroredRepost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';
import type { TwitterPost, TwitterProfile } from '../entities/twitter-post.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { MirroredLikeRepository } from '../repositories/mirrored-like-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { MirroredRepostRepository } from '../repositories/mirrored-repost-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { FediverseGateway } from './fediverse-gateway.ts';
import type { DeletionCandidate, MirroredPostDeletionService } from './mirrored-post-deletion-service.ts';
import type { ProxyActorService } from './proxy-actor-service.ts';
import type { ReferencedPostService } from './referenced-post-service.ts';
import type { Likers, TwitterGateway } from './twitter-gateway.ts';

const logger = getLogger(['rebird', 'twitter-engagement']);

// 1投稿あたり3リクエスト, 対象と頻度の上限
export const engagementWindow = Temporal.Duration.from({ hours: 48 });
export const engagementTargetLimit = 20;
export const engagementInterval = Temporal.Duration.from({ minutes: 5 });

export type TwitterEngagementDependencies = {
	twitterActions: TwitterActionRepository;
	twitterAccounts: TwitterAccountRepository;
	fediverseAccounts: FediverseAccountRepository;
	proxyActors: ProxyActorRepository;
	mirroredPosts: MirroredPostRepository;
	mirroredLikes: MirroredLikeRepository;
	mirroredReposts: MirroredRepostRepository;
	followers: FollowerRepository;
	proxyActorLookup: Pick<ProxyActorService, 'resolveByTwitterUserId'>;
	references: Pick<ReferencedPostService, 'toContent'>;
	twitter: Pick<TwitterGateway, 'listReplies' | 'listLikers' | 'listReposters'>;
	fediverse: Pick<FediverseGateway, 'publishPost' | 'publishPostUpdate' | 'publishLike' | 'undoLike' | 'publishRepost'>;
	deletions: Pick<MirroredPostDeletionService, 'checkPublicCandidates' | 'markPresent'>;
	now: () => Temporal.Instant;
};

type EngagementContext = { action: TwitterAction & { resultTwitterPostId: string }; twitter: TwitterAccount; fediverse: FediverseAccount };

// Bridge経由の投稿への返信, いいね, リポストの反映
export class TwitterEngagementService {
	readonly #deps: TwitterEngagementDependencies;
	#lastPolledAt: Temporal.Instant | null = null;

	constructor(deps: TwitterEngagementDependencies) {
		this.#deps = deps;
	}

	async pollIfDue(): Promise<void> {
		const now = this.#deps.now();
		if (this.#lastPolledAt !== null && Temporal.Instant.compare(now, this.#lastPolledAt.add(engagementInterval)) < 0) return;
		this.#lastPolledAt = now;
		await this.poll();
	}

	async poll(): Promise<void> {
		const { twitterActions, twitterAccounts, now } = this.#deps;
		await this.resumePendingLikes();
		const failedUsers = new Set<string>();
		for (const action of twitterActions.listRecentPosted(now().subtract(engagementWindow), engagementTargetLimit)) {
			if (failedUsers.has(action.userId)) continue;
			const context = this.#context(action);
			if (context === undefined) continue;
			try {
				await this.#process(context);
			} catch (error) {
				if (isSessionProblem(error)) {
					twitterAccounts.markExpired(context.twitter.id, error.message, now());
					failedUsers.add(action.userId);
				}
				// 送信停止中は同じアカウントの残りを次回確認
				if (isRateLimitActive(error, now())) failedUsers.add(action.userId);
				logger.warn('Failed to read replies, likes and reposts of Twitter post {twitterPostId}: {error}', {
					twitterPostId: context.action.resultTwitterPostId,
					error: describeError(error),
				});
			}
		}
	}

	async resumePendingLikes(): Promise<void> {
		for (const like of this.#deps.mirroredLikes.listPending()) {
			const proxyActor = this.#deps.proxyActors.findById(like.proxyActorId);
			if (proxyActor !== undefined) await this.#deliverLike(proxyActor, like);
		}
		for (const like of this.#deps.mirroredLikes.listPendingUndos()) {
			const proxyActor = this.#deps.proxyActors.findById(like.proxyActorId);
			if (proxyActor !== undefined) await this.#deliverUndoLike(proxyActor, like);
		}
	}

	// 投稿後に紐付けし直したFediverseアカウントは対象外
	#context(action: TwitterAction): EngagementContext | undefined {
		const { resultTwitterPostId } = action;
		if (resultTwitterPostId === null) return undefined;
		const twitter = this.#deps.twitterAccounts.findByUserId(action.userId);
		if (twitter?.status !== 'active' || twitter.twitterUserId !== action.twitterUserId) return undefined;
		const fediverse = this.#deps.fediverseAccounts.findByUserId(action.userId);
		if (fediverse?.status !== 'verified' || fediverse.verifiedAt === null) return undefined;
		if (Temporal.Instant.compare(action.createdAt, fediverse.verifiedAt) < 0) return undefined;
		return { action: { ...action, resultTwitterPostId }, twitter, fediverse };
	}

	// 編集済みは最新版で取得, 古い版への返信含め収集
	async #process(context: EngagementContext): Promise<void> {
		const { twitter, twitterActions } = this.#deps;
		const session = toSessionRef(context.twitter);
		const versions = twitterActions.listVersionIds(context.action.resultTwitterPostId);
		const latest = versions.at(-1) ?? context.action.resultTwitterPostId;
		const replies = await twitter.listReplies(session, latest, versions);
		for (const reply of replies) {
			await this.#mirrorReply(context, reply);
		}
		await this.#detectDeletedReplies(context, replies);
		const likers = await twitter.listLikers(session, latest);
		for (const liker of likers.likers) {
			await this.#mirrorLike(context, liker, versions);
		}
		await this.#detectUnlikes(context, likers);
		for (const reposter of await twitter.listReposters(session, latest)) {
			await this.#mirrorRepost(context, reposter, versions);
		}
	}

	// 取得した返信より古い返信は対象外, 返信元は公開アカウントのみ
	async #detectDeletedReplies(context: EngagementContext, replies: readonly TwitterPost[]): Promise<void> {
		const { mirroredPosts, proxyActors, deletions } = this.#deps;
		const oldest = replies.map(reply => reply.id).toSorted(compareTwitterPostIds)[0];
		// 編集済みは初版と最新版のどちらのIDでも照合
		const fetchedIds = new Set(replies.flatMap(reply => [reply.id, reply.initialPostId]));
		const candidates: DeletionCandidate[] = [];
		for (const mirrored of mirroredPosts.listRepliesTo(context.action.fediverseObjectId)) {
			const latestId = mirrored.latestTwitterPostId ?? mirrored.twitterPostId;
			if (fetchedIds.has(mirrored.twitterPostId) || fetchedIds.has(latestId)) {
				deletions.markPresent(mirrored);
				continue;
			}
			if (oldest !== undefined && compareTwitterPostIds(latestId, oldest) < 0) continue;
			const proxyActor = proxyActors.findById(mirrored.proxyActorId);
			if (proxyActor !== undefined) candidates.push({ proxyActor, post: mirrored });
		}
		await deletions.checkPublicCandidates(candidates);
	}

	// 一覧の完全性を確認できた時のみ判定
	async #detectUnlikes(context: EngagementContext, likers: Likers): Promise<void> {
		const { mirroredLikes, proxyActors, now } = this.#deps;
		if (!likers.complete) return;
		const likerIds = new Set(likers.likerIds);
		for (const { like, twitterUserId } of mirroredLikes.listActiveByTwitterAction(context.action.id)) {
			if (likerIds.has(twitterUserId)) continue;
			const unliked = mirroredLikes.markUnliked(like.id, now());
			// Like未配送分はUndo不要
			if (unliked?.status !== 'delivered') continue;
			const proxyActor = proxyActors.findById(unliked.proxyActorId);
			if (proxyActor !== undefined) await this.#deliverUndoLike(proxyActor, unliked);
		}
	}

	async #mirrorReply(context: EngagementContext, reply: TwitterPost): Promise<void> {
		const { mirroredPosts, twitterActions, proxyActorLookup, references, now } = this.#deps;
		if (reply.authorId === context.twitter.twitterUserId || reply.authorProtected || reply.repost !== null) return;
		// Fediverseから送信した返信と編集の折り返し防止
		if (twitterActions.existsByResultPostId(reply.id) || twitterActions.existsByResultPostId(reply.initialPostId)) return;
		const text = stripReplyMentions(reply.text);
		if (!hasContent(text, reply)) return;
		const replyTo = {
			replyToObjectId: context.action.fediverseObjectId,
			replyToActorId: context.fediverse.actorId,
			replyToActorHandle: context.fediverse.handle,
			replyToInboxUrl: context.fediverse.inboxUrl,
		};
		const existing = mirroredPosts.findByTwitterPostId(reply.initialPostId) ?? mirroredPosts.findByTwitterPostId(reply.id);
		if (existing !== undefined) {
			await this.#applyReplyEdit(existing, reply, text);
			// 引用やリポストの対象として先に作成された返信
			const promoted = existing.status === 'referenced' ? mirroredPosts.promoteReferencedReply(existing.id, replyTo, now()) : undefined;
			const proxyActor = promoted === undefined ? undefined : this.#deps.proxyActors.findById(promoted.proxyActorId);
			if (promoted !== undefined && proxyActor !== undefined) await this.#deliverReply(proxyActor, promoted);
			return;
		}
		const proxyActor = await proxyActorLookup.resolveByTwitterUserId(reply.authorId);
		if (proxyActor === undefined) return;
		const edited = reply.initialPostId !== reply.id;
		const mirrored = mirroredPosts.startReply(
			{
				proxyActorId: proxyActor.id,
				twitterPostId: reply.initialPostId,
				latestTwitterPostId: edited ? reply.id : null,
				publishedAt: edited ? twitterPostIdInstant(reply.initialPostId) : reply.createdAt,
				...(await references.toContent(reply, text)),
				...replyTo,
			},
			now(),
		);
		if (mirrored !== null) await this.#deliverReply(proxyActor, mirrored);
	}

	// 反映済みの返信の編集後の版
	async #applyReplyEdit(existing: MirroredPost, reply: TwitterPost, text: string): Promise<void> {
		const { mirroredPosts, proxyActors, references, now } = this.#deps;
		if (compareTwitterPostIds(reply.id, existing.latestTwitterPostId ?? existing.twitterPostId) <= 0) return;
		const updated = mirroredPosts.applyEdit(existing.id, reply.id, await references.toContent(reply, text), now());
		const proxyActor = proxyActors.findById(existing.proxyActorId);
		if (updated?.status === 'update_pending' && proxyActor !== undefined) await this.#deliverReply(proxyActor, updated);
	}

	async #mirrorLike(context: EngagementContext, liker: TwitterProfile, versions: readonly string[]): Promise<void> {
		const { mirroredLikes, twitterActions, proxyActorLookup, now } = this.#deps;
		if (liker.id === context.twitter.twitterUserId || liker.protected) return;
		// Fediverseから反映したいいねの折り返し防止
		if (twitterActions.existsReflectedReaction('like', liker.id, versions)) return;
		const proxyActor = await proxyActorLookup.resolveByTwitterUserId(liker.id);
		if (proxyActor === undefined) return;
		const like = mirroredLikes.start(
			{
				proxyActorId: proxyActor.id,
				twitterActionId: context.action.id,
				targetObjectId: context.action.fediverseObjectId,
				targetActorId: context.fediverse.actorId,
				targetInboxUrl: context.fediverse.inboxUrl,
			},
			now(),
		);
		if (like !== null) await this.#deliverLike(proxyActor, like);
	}

	async #mirrorRepost(context: EngagementContext, reposter: TwitterProfile, versions: readonly string[]): Promise<void> {
		const { mirroredReposts, twitterActions, followers, proxyActorLookup, now } = this.#deps;
		if (reposter.id === context.twitter.twitterUserId || reposter.protected) return;
		// Fediverseから反映したリポストの折り返し防止
		if (twitterActions.existsReflectedReaction('repost', reposter.id, versions)) return;
		const proxyActor = await proxyActorLookup.resolveByTwitterUserId(reposter.id);
		if (proxyActor === undefined) return;
		// フォロワーへの配送との重複防止
		const following = followers.find(proxyActor.id, context.fediverse.actorId) !== undefined;
		const repost = mirroredReposts.start(
			{
				proxyActorId: proxyActor.id,
				twitterPostId: context.action.resultTwitterPostId,
				objectId: context.action.fediverseObjectId,
				audience: 'public',
				recipients: [],
				notifyActorId: following ? null : context.fediverse.actorId,
				notifyInboxUrl: following ? null : context.fediverse.inboxUrl,
				status: 'pending',
			},
			now(),
		);
		if (repost !== null) await this.#deliverRepost(proxyActor, repost);
	}

	// 失敗分は次回の取得時に再送
	async #deliverReply(proxyActor: ProxyActor, mirrored: MirroredPost): Promise<void> {
		try {
			if (mirrored.status === 'update_pending') {
				await this.#deps.fediverse.publishPostUpdate(proxyActor, mirrored);
			} else {
				await this.#deps.fediverse.publishPost(proxyActor, mirrored);
			}
		} catch (error) {
			logger.error('Failed to enqueue delivery of reply {mirroredPostId}; it will be retried: {error}', {
				mirroredPostId: mirrored.id,
				error,
			});
			return;
		}
		this.#deps.mirroredPosts.markDelivered(mirrored, this.#deps.now(), snapshotDeliveryTargets(this.#deps.followers, proxyActor));
	}

	async #deliverLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void> {
		try {
			await this.#deps.fediverse.publishLike(proxyActor, like);
		} catch (error) {
			logger.error('Failed to enqueue delivery of like {mirroredLikeId}; it will be retried: {error}', { mirroredLikeId: like.id, error });
			return;
		}
		this.#deps.mirroredLikes.markDelivered(like.id, this.#deps.now());
	}

	async #deliverRepost(proxyActor: ProxyActor, repost: MirroredRepost): Promise<void> {
		try {
			await this.#deps.fediverse.publishRepost(proxyActor, repost);
		} catch (error) {
			logger.error('Failed to enqueue delivery of repost {mirroredRepostId}; it will be retried: {error}', {
				mirroredRepostId: repost.id,
				error,
			});
			return;
		}
		this.#deps.mirroredReposts.markDelivered(repost.id, this.#deps.now());
	}

	async #deliverUndoLike(proxyActor: ProxyActor, like: MirroredLike): Promise<void> {
		try {
			await this.#deps.fediverse.undoLike(proxyActor, like);
		} catch (error) {
			logger.error('Failed to enqueue undo of like {mirroredLikeId}; it will be retried: {error}', { mirroredLikeId: like.id, error });
			return;
		}
		this.#deps.mirroredLikes.markUndoDelivered(like.id, this.#deps.now());
	}
}

function describeError(error: unknown): string {
	return error instanceof TwitterClientError ? `${error.kind}: ${error.message}` : String(error);
}
