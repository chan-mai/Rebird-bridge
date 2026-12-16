import { getLogger } from '@logtape/logtape';
import { isRateLimitActive, isRateLimited, TwitterClientError } from '../clients/twitter/errors.ts';

import type { DeliveryTarget, MirroredPost } from '../entities/mirrored-post.ts';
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
// Create配送先の保持期間, 削除確認期間48時間と余裕分
export const deliveryTargetRetention = Temporal.Duration.from({ hours: 72 });

export type MirroredPostDeletionDependencies = {
	mirroredPosts: MirroredPostRepository;
	followers: FollowerRepository;
	proxyActors: ProxyActorRepository;
	publicTwitter: Pick<TwitterPublicGateway, 'checkPost'>;
	fediverse: Pick<FediverseGateway, 'deletePost'>;
	now: () => Temporal.Instant;
};

export type DeletionCandidate = { proxyActor: ProxyActor; post: MirroredPost };

// Twitter上で削除された投稿のDelete配送
export class MirroredPostDeletionService {
	readonly #deps: MirroredPostDeletionDependencies;

	constructor(deps: MirroredPostDeletionDependencies) {
		this.#deps = deps;
	}

	markPresent(post: MirroredPost): void {
		if (post.deletionSuspectedAt !== null) this.#deps.mirroredPosts.clearDeletionSuspicion(post.id, this.#deps.now());
	}

	// 未照会と最終照会の古い投稿を優先, 上限件数までfxtwitterで確認, 送信停止中は中断
	async checkPublicCandidates(candidates: readonly DeletionCandidate[]): Promise<void> {
		const selected = candidates
			.filter(candidate => this.isCheckDue(candidate.post))
			.toSorted((a, b) => compareCheckedAt(a.post.existenceCheckedAt, b.post.existenceCheckedAt))
			.slice(0, deletionCheckLimit);
		for (const { proxyActor, post } of selected) {
			if (!(await this.#checkPublic(proxyActor, post))) break;
		}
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
		// Create未配送分と引用やリポストの対象はDelete不要
		if (deleted.status === 'delivered' || deleted.status === 'update_pending') await this.#deliver(proxyActor, deleted);
	}

	async resumePendingDeletions(): Promise<void> {
		const { mirroredPosts, proxyActors, now } = this.#deps;
		for (const post of mirroredPosts.listPendingDeletions()) {
			const proxyActor = proxyActors.findById(post.proxyActorId);
			if (proxyActor !== undefined) await this.#deliver(proxyActor, post);
		}
		mirroredPosts.purgeDeliveryTargets(now().subtract(deliveryTargetRetention));
	}

	// 不在の初回確認から再確認間隔の経過後のみ確認
	isCheckDue(post: MirroredPost): boolean {
		if (post.deletionSuspectedAt === null) return true;
		return Temporal.Instant.compare(this.#deps.now(), post.deletionSuspectedAt.add(deletionConfirmDelay)) >= 0;
	}

	// 非公開等の判定不能時は保留, 戻り値は後続の確認可否
	async #checkPublic(proxyActor: ProxyActor, post: MirroredPost): Promise<boolean> {
		let availability: Awaited<ReturnType<TwitterPublicGateway['checkPost']>>;
		try {
			// 編集済みは最新版で確認
			availability = await this.#deps.publicTwitter.checkPost(post.latestTwitterPostId ?? post.twitterPostId);
		} catch (error) {
			logger.warn('Could not check whether Twitter post {twitterPostId} exists: {error}', {
				twitterPostId: post.twitterPostId,
				error: describeError(error),
			});
			// 未照会のまま確認順を維持, 送信停止中のみ後続を中断
			if (isRateLimited(error)) return !isRateLimitActive(error, this.#deps.now());
			this.#deps.mirroredPosts.markExistenceChecked(post.id, this.#deps.now());
			return true;
		}
		this.#deps.mirroredPosts.markExistenceChecked(post.id, this.#deps.now());
		if (availability === 'available') this.markPresent(post);
		else if (availability === 'not_found') await this.recordMissing(proxyActor, post);
		return true;
	}

	// Create配送先へ送信, 記録のない投稿は現在のフォロワーへ送信
	async #deliver(proxyActor: ProxyActor, post: MirroredPost): Promise<void> {
		const { mirroredPosts, fediverse, now } = this.#deps;
		const stored = mirroredPosts.listDeliveryTargets(post.id);
		try {
			if (post.audience === 'limited') {
				const recipients = resolveLimitedRecipients(this.#deps, proxyActor, post);
				const targets = stored.length > 0 ? stored : toLimitedTargets(recipients);
				await fediverse.deletePost(proxyActor, post, { addressees: recipients.addressees, targets });
			} else {
				await fediverse.deletePost(proxyActor, post, { addressees: [], targets: stored.length > 0 ? stored : undefined });
			}
		} catch (error) {
			logger.error('Failed to enqueue deletion of {mirroredPostId}; it will be retried: {error}', { mirroredPostId: post.id, error });
			return;
		}
		mirroredPosts.markDeletionDelivered(post.id, now());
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

// Create配送時点の配送先, limited投稿は個別inboxのみ
export function snapshotDeliveryTargets(
	followers: Pick<FollowerRepository, 'listByProxyActor'>,
	proxyActor: ProxyActor,
	recipients?: LimitedRecipients,
): DeliveryTarget[] {
	if (recipients !== undefined) return toLimitedTargets(recipients);
	return followers.listByProxyActor(proxyActor.id).map(follower => ({
		actorId: follower.actorId,
		inboxUrl: follower.inboxUrl,
		sharedInboxUrl: follower.sharedInboxUrl,
	}));
}

function toLimitedTargets(recipients: LimitedRecipients): DeliveryTarget[] {
	return recipients.inboxes.map(inbox => ({ actorId: inbox.actorId, inboxUrl: inbox.inboxUrl, sharedInboxUrl: null }));
}

function compareCheckedAt(a: Temporal.Instant | null, b: Temporal.Instant | null): number {
	if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
	return Temporal.Instant.compare(a, b);
}

function describeError(error: unknown): string {
	return error instanceof TwitterClientError ? `${error.kind}: ${error.message}` : String(error);
}
