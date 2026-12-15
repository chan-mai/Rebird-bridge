import { getLogger } from '@logtape/logtape';
import { TwitterClientError } from '../clients/twitter/errors.ts';

import type { MirroredPost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { FediverseGateway, LimitedRecipients } from './fediverse-gateway.ts';
import type { TwitterPublicGateway } from './twitter-public-gateway.ts';

const logger = getLogger(['rebird', 'mirrored-post-deletion']);

// 削除確定までの再確認間隔, 一時的な取得漏れ対策
export const deletionConfirmDelay = Temporal.Duration.from({ minutes: 5 });
// 1回の取得あたりのfxtwitter照会上限
export const deletionCheckLimit = 5;

export type MirroredPostDeletionDependencies = {
	mirroredPosts: MirroredPostRepository;
	followers: FollowerRepository;
	proxyActors: ProxyActorRepository;
	publicTwitter: Pick<TwitterPublicGateway, 'checkPost'>;
	fediverse: Pick<FediverseGateway, 'deletePost'>;
	now: () => Temporal.Instant;
};

// Twitter上で削除された投稿のDelete配送
export class MirroredPostDeletionService {
	readonly #deps: MirroredPostDeletionDependencies;

	constructor(deps: MirroredPostDeletionDependencies) {
		this.#deps = deps;
	}

	markPresent(post: MirroredPost): void {
		if (post.deletionSuspectedAt !== null) this.#deps.mirroredPosts.clearDeletionSuspicion(post.id, this.#deps.now());
	}

	// fxtwitterで存在確認, 非公開等の判定不能時は保留
	async checkPublic(proxyActor: ProxyActor, post: MirroredPost): Promise<void> {
		if (!this.isCheckDue(post)) return;
		let availability: Awaited<ReturnType<TwitterPublicGateway['checkPost']>>;
		try {
			availability = await this.#deps.publicTwitter.checkPost(post.twitterPostId);
		} catch (error) {
			logger.warn('Could not check whether Twitter post {twitterPostId} exists: {error}', {
				twitterPostId: post.twitterPostId,
				error: describeError(error),
			});
			return;
		}
		if (availability === 'available') this.markPresent(post);
		else if (availability === 'not_found') await this.recordMissing(proxyActor, post);
	}

	// 間隔を空けた2回目の不在確認で削除確定
	async recordMissing(proxyActor: ProxyActor, post: MirroredPost): Promise<void> {
		const { mirroredPosts, now } = this.#deps;
		if (post.deletionSuspectedAt === null) {
			mirroredPosts.markDeletionSuspected(post.id, now());
			return;
		}
		if (!this.isCheckDue(post)) return;
		const deleted = mirroredPosts.markDeleted(post.id, now());
		if (deleted === undefined) return;
		logger.info('Twitter post {twitterPostId} was deleted', { twitterPostId: deleted.twitterPostId });
		// Create未配送分はDelete不要
		if (deleted.status === 'delivered') await this.#deliver(proxyActor, deleted);
	}

	async resumePendingDeletions(): Promise<void> {
		for (const post of this.#deps.mirroredPosts.listPendingDeletions()) {
			const proxyActor = this.#deps.proxyActors.findById(post.proxyActorId);
			if (proxyActor !== undefined) await this.#deliver(proxyActor, post);
		}
	}

	// 不在の初回確認から再確認間隔の経過後のみ確認
	isCheckDue(post: MirroredPost): boolean {
		if (post.deletionSuspectedAt === null) return true;
		return Temporal.Instant.compare(this.#deps.now(), post.deletionSuspectedAt.add(deletionConfirmDelay)) >= 0;
	}

	// 失敗分は次回の取得時に再送
	async #deliver(proxyActor: ProxyActor, post: MirroredPost): Promise<void> {
		try {
			if (post.audience === 'limited') {
				await this.#deps.fediverse.deletePost(proxyActor, post, resolveLimitedRecipients(this.#deps, proxyActor, post));
			} else {
				await this.#deps.fediverse.deletePost(proxyActor, post);
			}
		} catch (error) {
			logger.error('Failed to enqueue deletion of {mirroredPostId}; it will be retried: {error}', { mirroredPostId: post.id, error });
			return;
		}
		this.#deps.mirroredPosts.markDeletionDelivered(post.id, this.#deps.now());
	}
}

// 宛先のうちフォロー中のアクターへ配送
export function resolveLimitedRecipients(
	deps: { mirroredPosts: Pick<MirroredPostRepository, 'listRecipients'>; followers: Pick<FollowerRepository, 'find'> },
	proxyActor: ProxyActor,
	post: MirroredPost,
): LimitedRecipients {
	const addressees = deps.mirroredPosts.listRecipients(post.id);
	const inboxes = addressees.flatMap(actorId => {
		const follower = deps.followers.find(proxyActor.id, actorId);
		return follower === undefined ? [] : [{ actorId: follower.actorId, inboxUrl: follower.inboxUrl }];
	});
	return { addressees, inboxes };
}

function describeError(error: unknown): string {
	return error instanceof TwitterClientError ? `${error.kind}: ${error.message}` : String(error);
}
