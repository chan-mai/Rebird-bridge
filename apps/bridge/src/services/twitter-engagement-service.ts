import { getLogger } from '@logtape/logtape';
import { TwitterClientError } from '../clients/twitter/errors.ts';
import { compareTwitterPostIds, stripReplyMentions } from '../entities/twitter-post.ts';
import { snapshotDeliveryTargets } from './mirrored-post-deletion-service.ts';
import { isSessionProblem, toSessionRef } from './twitter-account-service.ts';

import type { FediverseAccount } from '../entities/fediverse-account.ts';
import type { MirroredLike } from '../entities/mirrored-like.ts';
import type { MirroredPost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';
import type { TwitterPost, TwitterProfile } from '../entities/twitter-post.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { MirroredLikeRepository } from '../repositories/mirrored-like-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { FediverseGateway } from './fediverse-gateway.ts';
import type { DeletionCandidate, MirroredPostDeletionService } from './mirrored-post-deletion-service.ts';
import type { ProxyActorService } from './proxy-actor-service.ts';
import type { Likers, TwitterGateway } from './twitter-gateway.ts';

const logger = getLogger(['rebird', 'twitter-engagement']);

// 1投稿あたり2リクエスト, 対象と頻度の上限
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
	followers: FollowerRepository;
	proxyActorLookup: Pick<ProxyActorService, 'resolveByTwitterUserId'>;
	twitter: Pick<TwitterGateway, 'listReplies' | 'listLikers'>;
	fediverse: Pick<FediverseGateway, 'publishPost' | 'publishLike' | 'undoLike'>;
	deletions: Pick<MirroredPostDeletionService, 'checkPublicCandidates' | 'markPresent'>;
	now: () => Temporal.Instant;
};

type EngagementContext = { action: TwitterAction & { resultTwitterPostId: string }; twitter: TwitterAccount; fediverse: FediverseAccount };

// Bridge経由の投稿への返信といいねの反映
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
				logger.warn('Failed to read replies and likes of Twitter post {twitterPostId}: {error}', {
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

	async #process(context: EngagementContext): Promise<void> {
		const { twitter } = this.#deps;
		const session = toSessionRef(context.twitter);
		const replies = await twitter.listReplies(session, context.action.resultTwitterPostId);
		for (const reply of replies) {
			await this.#mirrorReply(context, reply);
		}
		await this.#detectDeletedReplies(context, replies);
		const likers = await twitter.listLikers(session, context.action.resultTwitterPostId);
		for (const liker of likers.likers) {
			await this.#mirrorLike(context, liker);
		}
		await this.#detectUnlikes(context, likers);
	}

	// 取得した返信より古い返信は対象外, 返信元は公開アカウントのみ
	async #detectDeletedReplies(context: EngagementContext, replies: readonly TwitterPost[]): Promise<void> {
		const { mirroredPosts, proxyActors, deletions } = this.#deps;
		const oldest = replies.map(reply => reply.id).toSorted(compareTwitterPostIds)[0];
		const fetchedIds = new Set(replies.map(reply => reply.id));
		const candidates: DeletionCandidate[] = [];
		for (const mirrored of mirroredPosts.listRepliesTo(context.action.fediverseObjectId)) {
			if (fetchedIds.has(mirrored.twitterPostId)) {
				deletions.markPresent(mirrored);
				continue;
			}
			if (oldest !== undefined && compareTwitterPostIds(mirrored.twitterPostId, oldest) < 0) continue;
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
		const { mirroredPosts, twitterActions, proxyActorLookup, now } = this.#deps;
		if (reply.authorId === context.twitter.twitterUserId || reply.authorProtected) return;
		if (reply.isRepost || reply.isQuote || reply.hasMedia) return;
		if (mirroredPosts.existsByTwitterPostId(reply.id)) return;
		// Fediverseから送信した返信の折り返し防止
		if (twitterActions.existsByResultPostId(reply.id)) return;
		const text = stripReplyMentions(reply.text);
		if (text === '') return;
		const proxyActor = await proxyActorLookup.resolveByTwitterUserId(reply.authorId);
		if (proxyActor === undefined) return;
		const mirrored = mirroredPosts.startReply(
			{
				proxyActorId: proxyActor.id,
				twitterPostId: reply.id,
				text,
				publishedAt: reply.createdAt,
				replyToObjectId: context.action.fediverseObjectId,
				replyToActorId: context.fediverse.actorId,
				replyToActorHandle: context.fediverse.handle,
				replyToInboxUrl: context.fediverse.inboxUrl,
			},
			now(),
		);
		if (mirrored !== null) await this.#deliverReply(proxyActor, mirrored);
	}

	async #mirrorLike(context: EngagementContext, liker: TwitterProfile): Promise<void> {
		const { mirroredLikes, twitterActions, proxyActorLookup, now } = this.#deps;
		if (liker.id === context.twitter.twitterUserId || liker.protected) return;
		// Fediverseから反映したいいねの折り返し防止
		if (twitterActions.existsSucceededLike(liker.id, context.action.resultTwitterPostId)) return;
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

	// 失敗分は次回の取得時に再送
	async #deliverReply(proxyActor: ProxyActor, mirrored: MirroredPost): Promise<void> {
		try {
			await this.#deps.fediverse.publishPost(proxyActor, mirrored);
		} catch (error) {
			logger.error('Failed to enqueue delivery of reply {mirroredPostId}; it will be retried: {error}', {
				mirroredPostId: mirrored.id,
				error,
			});
			return;
		}
		this.#deps.mirroredPosts.markDelivered(mirrored.id, this.#deps.now(), snapshotDeliveryTargets(this.#deps.followers, proxyActor));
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
