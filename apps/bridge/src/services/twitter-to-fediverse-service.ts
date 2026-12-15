import { getLogger } from '@logtape/logtape';
import { TwitterClientError } from '../clients/twitter/errors.ts';
import { toProxyActorProfile } from '../entities/proxy-actor.ts';
import { compareTwitterPostIds, getMirrorSkipReason, normalizePostText } from '../entities/twitter-post.ts';
import { resolveLimitedRecipients, snapshotDeliveryTargets } from './mirrored-post-deletion-service.ts';
import { isSessionProblem, toSessionRef } from './twitter-account-service.ts';

import type { MirroredPost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';
import type { PostAudience, TwitterPost, TwitterPublicProfile } from '../entities/twitter-post.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { SubscriptionRepository } from '../repositories/subscription-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { FediverseGateway } from './fediverse-gateway.ts';
import type { DeletionCandidate, MirroredPostDeletionService } from './mirrored-post-deletion-service.ts';
import type { TwitterGateway } from './twitter-gateway.ts';
import type { TwitterPublicGateway } from './twitter-public-gateway.ts';

const logger = getLogger(['rebird', 'twitter-to-fediverse']);

// 削除確認の対象期間, 投稿日時基準
export const deletionCheckWindow = Temporal.Duration.from({ hours: 48 });

export type TwitterToFediverseDependencies = {
	proxyActors: ProxyActorRepository;
	subscriptions: SubscriptionRepository;
	mirroredPosts: MirroredPostRepository;
	twitterActions: TwitterActionRepository;
	twitterAccounts: TwitterAccountRepository;
	fediverseAccounts: FediverseAccountRepository;
	followers: FollowerRepository;
	twitter: Pick<TwitterGateway, 'listUserPosts'>;
	publicTwitter: TwitterPublicGateway;
	fediverse: Pick<FediverseGateway, 'publishPost' | 'updateProxyActor'>;
	deletions: Pick<MirroredPostDeletionService, 'checkPublicCandidates' | 'recordMissing' | 'markPresent' | 'resumePendingDeletions'>;
	now: () => Temporal.Instant;
};

type FetchedPosts =
	| { ok: true; audience: 'public'; posts: TwitterPost[] }
	// readersは閲覧を確認済み, uncheckedは未確認の購読者
	| { ok: true; audience: 'limited'; posts: TwitterPost[]; readers: TwitterAccount[]; unchecked: TwitterAccount[] }
	| { ok: false; error: string };

export type PollResult =
	| { outcome: 'skipped'; reason: 'not_subscribed' | 'posting_in_progress' }
	| { outcome: 'polled'; published: number }
	| { outcome: 'failed'; error: string };

export class TwitterToFediverseService {
	readonly #deps: TwitterToFediverseDependencies;

	constructor(deps: TwitterToFediverseDependencies) {
		this.#deps = deps;
	}

	async pollAll(): Promise<void> {
		await this.resumePendingDeliveries();
		for (const proxyActor of this.#deps.proxyActors.listPollable()) {
			try {
				await this.pollProxyActor(proxyActor.id);
			} catch (error) {
				logger.error('Failed to process Twitter posts of {proxyActorId}: {error}', { proxyActorId: proxyActor.id, error });
			}
		}
	}

	async pollProxyActor(proxyActorId: string): Promise<PollResult> {
		const { proxyActors, now } = this.#deps;
		const before = this.#checkPollable(proxyActorId);
		if (before.outcome === 'skipped') return before;

		const fetched = await this.#fetchPosts(before.proxyActor);
		if (!fetched.ok) {
			proxyActors.updatePollState(proxyActorId, { lastPolledAt: now(), lastPollError: fetched.error });
			logger.warn('Failed to poll Twitter posts of {proxyActorId}: {error}', { proxyActorId, error: fetched.error });
			return { outcome: 'failed', error: fetched.error };
		}

		const hasNewPosts = fetched.posts.some(post => compareTwitterPostIds(post.id, before.proxyActor.twitterCursor ?? '0') > 0);
		const recipients =
			fetched.audience === 'limited' && hasNewPosts
				? await this.#collectRecipients(before.proxyActor, fetched.readers, fetched.unchecked)
				: [];

		// 取得待ち中の購読解除, 投稿開始を反映
		const after = this.#checkPollable(proxyActorId);
		if (after.outcome === 'skipped') return after;
		const { proxyActor, unresolved } = after;

		const cursor = proxyActor.twitterCursor ?? '0';
		const newPosts = fetched.posts
			.filter(post => compareTwitterPostIds(post.id, cursor) > 0)
			.toSorted((a, b) => compareTwitterPostIds(a.id, b.id));
		const started: MirroredPost[] = [];
		for (const post of newPosts) {
			const mirrored = this.#accept(proxyActor, post, unresolved, fetched.audience, recipients);
			if (mirrored !== null) started.push(mirrored);
		}
		proxyActors.updatePollState(proxyActor.id, {
			twitterCursor: newPosts.at(-1)?.id ?? proxyActor.twitterCursor,
			lastPolledAt: now(),
			lastPollError: null,
		});

		let published = 0;
		for (const mirrored of started) {
			if (await this.#publish(proxyActor, mirrored)) published++;
		}
		await this.#detectDeletions(proxyActor, fetched.audience, fetched.posts);
		return { outcome: 'polled', published };
	}

	// Object ID固定, 再送で重複なし
	async resumePendingDeliveries(): Promise<void> {
		for (const mirrored of this.#deps.mirroredPosts.listPending()) {
			const proxyActor = this.#deps.proxyActors.findById(mirrored.proxyActorId);
			if (proxyActor !== undefined) await this.#publish(proxyActor, mirrored);
		}
		await this.#deps.deletions.resumePendingDeletions();
	}

	// 取得範囲内の不在投稿のみ対象, 公開アカウントの空一覧は全候補が対象
	async #detectDeletions(proxyActor: ProxyActor, audience: PostAudience, posts: readonly TwitterPost[]): Promise<void> {
		const { mirroredPosts, deletions, now } = this.#deps;
		const ownPostIds = posts.filter(post => post.authorId === proxyActor.twitterUserId).map(post => post.id);
		const oldest = ownPostIds.toSorted(compareTwitterPostIds)[0];
		// セッション取得の空一覧は不在の根拠外
		if (oldest === undefined && audience === 'limited') return;
		const fetchedIds = new Set(posts.map(post => post.id));
		const publicCandidates: DeletionCandidate[] = [];
		for (const mirrored of mirroredPosts.listDeletionCandidates(proxyActor.id, now().subtract(deletionCheckWindow))) {
			if (fetchedIds.has(mirrored.twitterPostId)) {
				deletions.markPresent(mirrored);
			} else if (oldest !== undefined && compareTwitterPostIds(mirrored.twitterPostId, oldest) < 0) {
				continue;
			} else if (audience === 'limited') {
				await deletions.recordMissing(proxyActor, mirrored);
			} else {
				publicCandidates.push({ proxyActor, post: mirrored });
			}
		}
		await deletions.checkPublicCandidates(publicCandidates);
	}

	// 公開アカウントはfxtwitter, 鍵アカウントは購読者のセッション
	async #fetchPosts(proxyActor: ProxyActor): Promise<FetchedPosts> {
		const { publicTwitter } = this.#deps;
		let profile: TwitterPublicProfile | null;
		try {
			profile = await publicTwitter.findProfile(proxyActor.twitterUserId);
		} catch (error) {
			return { ok: false, error: describeError(error) };
		}
		if (profile === null) return { ok: false, error: 'The Twitter account was not found' };
		await this.#syncProfile(proxyActor, profile);
		if (profile.protected) return this.#fetchProtectedPosts(proxyActor);
		try {
			return { ok: true, audience: 'public', posts: await publicTwitter.listPosts(profile) };
		} catch (error) {
			return { ok: false, error: describeError(error) };
		}
	}

	async #syncProfile(proxyActor: ProxyActor, profile: TwitterPublicProfile): Promise<void> {
		const updated = this.#deps.proxyActors.updateProfile(proxyActor.id, toProxyActorProfile(profile));
		if (updated === undefined) return;
		try {
			await this.#deps.fediverse.updateProxyActor(updated);
		} catch (error) {
			logger.error('Failed to send the profile update of {proxyActorId}: {error}', { proxyActorId: proxyActor.id, error });
		}
	}

	// 先に購読した利用者から順に閲覧可否を確認
	async #fetchProtectedPosts(proxyActor: ProxyActor): Promise<FetchedPosts> {
		const accounts = this.#deps.subscriptions.listPollingAccounts(proxyActor.id);
		const errors: string[] = [];
		for (const [index, account] of accounts.entries()) {
			const read = await this.#readAs(account, proxyActor);
			if (read.readable) {
				return { ok: true, audience: 'limited', posts: read.posts, readers: [account], unchecked: accounts.slice(index + 1) };
			}
			if (read.error !== undefined) errors.push(read.error);
		}
		const reason = accounts.length === 0 ? 'No subscriber is signed in to Twitter' : 'No subscriber can view the protected Twitter account';
		return { ok: false, error: errors.length === 0 ? reason : `${reason}: ${errors.join('; ')}` };
	}

	// 対象アカウント自身の投稿が返る場合のみ閲覧可
	async #readAs(
		account: TwitterAccount,
		proxyActor: ProxyActor,
	): Promise<{ readable: true; posts: TwitterPost[] } | { readable: false; error?: string }> {
		try {
			const posts = await this.#deps.twitter.listUserPosts(toSessionRef(account), proxyActor.twitterUserId);
			return posts.some(post => post.authorId === proxyActor.twitterUserId) ? { readable: true, posts } : { readable: false };
		} catch (error) {
			if (isSessionProblem(error)) {
				this.#deps.twitterAccounts.markExpired(account.id, error.message, this.#deps.now());
			}
			return { readable: false, error: describeError(error) };
		}
	}

	// 閲覧可能な購読者のうちフォロー中のFediverseアカウント
	async #collectRecipients(proxyActor: ProxyActor, readers: TwitterAccount[], unchecked: TwitterAccount[]): Promise<string[]> {
		const { fediverseAccounts, followers } = this.#deps;
		const confirmed = [...readers];
		for (const account of unchecked) {
			if ((await this.#readAs(account, proxyActor)).readable) confirmed.push(account);
		}
		const recipients = new Set<string>();
		for (const account of confirmed) {
			const fediverseAccount = fediverseAccounts.findByUserId(account.userId);
			if (fediverseAccount?.status !== 'verified') continue;
			if (followers.find(proxyActor.id, fediverseAccount.actorId) !== undefined) recipients.add(fediverseAccount.actorId);
		}
		return [...recipients];
	}

	#checkPollable(
		proxyActorId: string,
	): { outcome: 'ready'; proxyActor: ProxyActor; unresolved: TwitterAction[] } | Extract<PollResult, { outcome: 'skipped' }> {
		const proxyActor = this.#deps.proxyActors.findById(proxyActorId);
		if (proxyActor === undefined || !this.#deps.proxyActors.isPollable(proxyActorId)) {
			return { outcome: 'skipped', reason: 'not_subscribed' };
		}
		const unresolved = this.#deps.twitterActions.listUnresolvedPosts(proxyActor.twitterUserId);
		// 投稿中はPost ID未記録, 取込で同期ループ
		if (unresolved.some(action => action.status === 'in_progress')) {
			return { outcome: 'skipped', reason: 'posting_in_progress' };
		}
		return { outcome: 'ready', proxyActor, unresolved };
	}

	#accept(
		proxyActor: ProxyActor,
		post: TwitterPost,
		unresolved: TwitterAction[],
		audience: PostAudience,
		recipients: readonly string[],
	): MirroredPost | null {
		const { mirroredPosts, twitterActions, now } = this.#deps;
		if (mirroredPosts.existsByTwitterPostId(post.id)) return null;
		// Fediverseから転送した投稿の取込防止
		if (twitterActions.existsByResultPostId(post.id)) return null;
		// 結果不明分と本文一致時はBridge自身の投稿扱い
		const ownPostIndex = unresolved.findIndex(candidate => isLikelySamePost(candidate, post));
		const ownPost = unresolved[ownPostIndex];
		if (ownPost !== undefined) {
			unresolved.splice(ownPostIndex, 1);
			twitterActions.markSucceeded(ownPost.id, { resultTwitterPostId: post.id }, now());
			logger.info('Resolved unknown action {actionId} as Twitter post {twitterPostId}', { actionId: ownPost.id, twitterPostId: post.id });
			return null;
		}
		const skipReason = getMirrorSkipReason(post, proxyActor.twitterUserId, proxyActor.syncStartedAt, audience);
		if (skipReason !== null) {
			logger.debug('Skipped Twitter post {twitterPostId}: {reason}', { twitterPostId: post.id, reason: skipReason });
			return null;
		}
		return mirroredPosts.startAndAdvanceCursor(
			{ proxyActorId: proxyActor.id, twitterPostId: post.id, text: post.text, publishedAt: post.createdAt, audience },
			recipients,
			now(),
		);
	}

	async #publish(proxyActor: ProxyActor, mirrored: MirroredPost): Promise<boolean> {
		const recipients = mirrored.audience === 'limited' ? resolveLimitedRecipients(this.#deps, proxyActor, mirrored) : undefined;
		try {
			await this.#deps.fediverse.publishPost(proxyActor, mirrored, recipients);
		} catch (error) {
			logger.error('Failed to enqueue delivery of {mirroredPostId}; it will be retried: {error}', { mirroredPostId: mirrored.id, error });
			return false;
		}
		const targets = snapshotDeliveryTargets(this.#deps.followers, proxyActor, recipients);
		this.#deps.mirroredPosts.markDelivered(mirrored.id, this.#deps.now(), targets);
		return true;
	}
}

function describeError(error: unknown): string {
	return error instanceof TwitterClientError ? `${error.kind}: ${error.message}` : String(error);
}

const ownPostWindowBefore = Temporal.Duration.from({ minutes: 1 });
const ownPostWindowAfter = Temporal.Duration.from({ minutes: 10 });

function isLikelySamePost(candidate: TwitterAction, post: TwitterPost): boolean {
	return (
		candidate.status === 'unknown' &&
		candidate.text !== null &&
		Temporal.Instant.compare(post.createdAt, candidate.createdAt.subtract(ownPostWindowBefore)) >= 0 &&
		Temporal.Instant.compare(post.createdAt, candidate.createdAt.add(ownPostWindowAfter)) <= 0 &&
		normalizePostText(candidate.text) === normalizePostText(post.text)
	);
}
