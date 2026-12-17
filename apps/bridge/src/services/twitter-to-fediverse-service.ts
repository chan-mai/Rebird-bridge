import { getLogger } from '@logtape/logtape';
import { isRateLimitActive, TwitterClientError } from '../clients/twitter/errors.ts';
import { toProxyActorProfile } from '../entities/proxy-actor.ts';
import { compareTwitterPostIds, getMirrorSkipReason, normalizePostText, twitterPostIdInstant } from '../entities/twitter-post.ts';
import { resolveLimitedRecipients, snapshotDeliveryTargets } from './mirrored-post-deletion-service.ts';
import { isSessionProblem, toSessionRef } from './twitter-account-service.ts';

import type { MirroredPost, MirroredRepost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { TwitterAction } from '../entities/twitter-action.ts';
import type { PostAudience, TwitterPost, TwitterPublicProfile, TwitterRepost } from '../entities/twitter-post.ts';
import type { DeferredTwitterPostRepository } from '../repositories/deferred-twitter-post-repository.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { MirroredRepostRepository } from '../repositories/mirrored-repost-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { SubscriptionRepository } from '../repositories/subscription-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { TwitterActionRepository } from '../repositories/twitter-action-repository.ts';
import type { FediverseGateway, LimitedRecipients } from './fediverse-gateway.ts';
import type { DeletionCandidate, MirroredPostDeletionService } from './mirrored-post-deletion-service.ts';
import type { ReferencedPostService } from './referenced-post-service.ts';
import type { TwitterGateway } from './twitter-gateway.ts';
import type { TwitterPublicGateway } from './twitter-public-gateway.ts';

const logger = getLogger(['rebird', 'twitter-to-fediverse']);

// 削除確認の対象期間, 投稿日時基準
export const deletionCheckWindow = Temporal.Duration.from({ hours: 48 });

export type TwitterToFediverseDependencies = {
	proxyActors: ProxyActorRepository;
	subscriptions: SubscriptionRepository;
	mirroredPosts: MirroredPostRepository;
	mirroredReposts: MirroredRepostRepository;
	deferredTwitterPosts: DeferredTwitterPostRepository;
	twitterActions: TwitterActionRepository;
	twitterAccounts: TwitterAccountRepository;
	fediverseAccounts: FediverseAccountRepository;
	followers: FollowerRepository;
	references: Pick<ReferencedPostService, 'resolve' | 'toContent'>;
	twitter: Pick<TwitterGateway, 'listUserPosts'>;
	publicTwitter: TwitterPublicGateway;
	fediverse: Pick<FediverseGateway, 'publishPost' | 'publishPostUpdate' | 'publishRepost' | 'updateProxyActor'>;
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

type Accepted = { kind: 'created' | 'edited'; post: MirroredPost } | null;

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
		const { proxyActors, mirroredReposts, deferredTwitterPosts, now } = this.#deps;
		const before = this.#checkPollable(proxyActorId);
		if (before.outcome === 'skipped') return before;

		const fetched = await this.#fetchPosts(before.proxyActor);
		if (!fetched.ok) {
			proxyActors.updatePollState(proxyActorId, { lastPolledAt: now(), lastPollError: fetched.error });
			logger.warn('Failed to poll Twitter posts of {proxyActorId}: {error}', { proxyActorId, error: fetched.error });
			return { outcome: 'failed', error: fetched.error };
		}

		const candidates = fetched.posts.filter(post => isNewPost(post, before.proxyActor.twitterCursor));
		const baseline = isRepostBaseline(before.proxyActor);
		// 時刻不明のリポストのみ初回取得で除外
		const hasNewReposts = fetched.posts.some(post => {
			const key = post.repost === null ? null : repostKey(post.repost);
			return key !== null && (post.repost?.repostedAt !== null || !baseline) && !mirroredReposts.exists(before.proxyActor.id, key);
		});
		const recipients =
			fetched.audience === 'limited' && (candidates.length > 0 || hasNewReposts)
				? await this.#collectRecipients(before.proxyActor, fetched.readers, fetched.unchecked)
				: [];
		const { posts, resumed, deferred } =
			fetched.audience === 'public'
				? await this.#withEditHistory(fetched.posts, candidates, deferredTwitterPosts.list(before.proxyActor.id))
				: { posts: fetched.posts, resumed: [], deferred: [] };

		// 取得待ち中の購読解除, 投稿開始を反映
		const after = this.#checkPollable(proxyActorId);
		if (after.outcome === 'skipped') return after;
		const { proxyActor, unresolved } = after;

		// 編集履歴未確認分は取得位置を進める前に保留, 次回以降に取得結果非依存で再処理
		for (const post of deferred) deferredTwitterPosts.save(proxyActor.id, post, now());
		const deferredIds = new Set(deferred.map(post => post.id));
		const fetchedNew = posts.filter(post => isNewPost(post, proxyActor.twitterCursor));
		const newPosts = [...new Map([...fetchedNew, ...resumed].map(post => [post.id, post])).values()]
			.filter(post => !deferredIds.has(post.id))
			.toSorted((a, b) => compareTwitterPostIds(a.id, b.id));
		const cursor = [proxyActor.twitterCursor, ...fetchedNew.map(post => post.id)]
			.filter(id => id !== null)
			.toSorted(compareTwitterPostIds)
			.at(-1);
		const created: MirroredPost[] = [];
		const edited: MirroredPost[] = [];
		for (const post of newPosts) {
			const accepted = await this.#accept(proxyActor, post, unresolved, fetched.audience, recipients);
			if (accepted?.kind === 'created') created.push(accepted.post);
			if (accepted?.kind === 'edited') edited.push(accepted.post);
		}
		for (const post of resumed) deferredTwitterPosts.delete(proxyActor.id, post.id);
		const reposts = await this.#acceptReposts(proxyActor, posts, fetched.audience, recipients);
		proxyActors.updatePollState(proxyActor.id, {
			twitterCursor: cursor ?? null,
			lastPolledAt: now(),
			lastPollError: null,
			repostsCheckedAt: now(),
		});

		let published = 0;
		for (const mirrored of created) {
			if (await this.#publish(proxyActor, mirrored)) published++;
		}
		for (const mirrored of edited) await this.#publish(proxyActor, mirrored);
		for (const repost of reposts) {
			if (await this.#announce(proxyActor, repost)) published++;
		}
		await this.#detectDeletions(proxyActor, fetched.audience, posts);
		return { outcome: 'polled', published };
	}

	// Object ID固定, 再送で重複なし
	async resumePendingDeliveries(): Promise<void> {
		for (const mirrored of this.#deps.mirroredPosts.listPending()) {
			const proxyActor = this.#deps.proxyActors.findById(mirrored.proxyActorId);
			if (proxyActor !== undefined) await this.#publish(proxyActor, mirrored);
		}
		for (const repost of this.#deps.mirroredReposts.listPending()) {
			const proxyActor = this.#deps.proxyActors.findById(repost.proxyActorId);
			if (proxyActor !== undefined) await this.#announce(proxyActor, repost);
		}
		await this.#deps.deletions.resumePendingDeletions();
	}

	// 取得範囲内の不在投稿のみ対象, 公開アカウントの空一覧は全候補が対象
	async #detectDeletions(proxyActor: ProxyActor, audience: PostAudience, posts: readonly TwitterPost[]): Promise<void> {
		const { mirroredPosts, deletions, now } = this.#deps;
		// リポストはリポスト元のID, 取得範囲の判定対象外
		const ownPosts = posts.filter(post => post.authorId === proxyActor.twitterUserId && post.repost === null);
		const oldest = ownPosts.map(post => post.id).toSorted(compareTwitterPostIds)[0];
		// セッション取得の空一覧は不在の根拠外
		if (oldest === undefined && audience === 'limited') return;
		// 編集済みは初版と最新版のどちらのIDでも照合
		const fetchedIds = new Set(ownPosts.flatMap(post => [post.id, post.initialPostId]));
		const publicCandidates: DeletionCandidate[] = [];
		for (const mirrored of mirroredPosts.listDeletionCandidates(proxyActor.id, now().subtract(deletionCheckWindow))) {
			const latestId = mirrored.latestTwitterPostId ?? mirrored.twitterPostId;
			if (fetchedIds.has(mirrored.twitterPostId) || fetchedIds.has(latestId)) {
				deletions.markPresent(mirrored);
			} else if (oldest !== undefined && compareTwitterPostIds(latestId, oldest) < 0) {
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

	// fxtwitterは編集履歴を含まず, 新規分と保留分を古い順に照会
	// resumedは照会できた保留分, deferredは送信停止中で未照会の分
	async #withEditHistory(
		posts: TwitterPost[],
		candidates: readonly TwitterPost[],
		pending: readonly TwitterPost[],
	): Promise<{ posts: TwitterPost[]; resumed: TwitterPost[]; deferred: TwitterPost[] }> {
		const candidateIds = new Set(candidates.map(post => post.id));
		const targets = [...candidates, ...pending.filter(post => !candidateIds.has(post.id))].toSorted((a, b) =>
			compareTwitterPostIds(a.id, b.id),
		);
		const initialIds = new Map<string, string>();
		let deferred: TwitterPost[] = [];
		for (const [index, post] of targets.entries()) {
			try {
				const initialPostId = await this.#deps.publicTwitter.findInitialPostId(post.id);
				if (initialPostId !== null) initialIds.set(post.id, initialPostId);
			} catch (error) {
				logger.warn('Could not read the edit history of Twitter post {twitterPostId}: {error}', {
					twitterPostId: post.id,
					error: describeError(error),
				});
				if (isRateLimitActive(error, this.#deps.now())) {
					deferred = targets.slice(index);
					break;
				}
			}
		}
		const withHistory = (post: TwitterPost): TwitterPost => {
			const initialPostId = post.repost === null ? initialIds.get(post.id) : undefined;
			return initialPostId === undefined ? post : { ...post, initialPostId };
		};
		const deferredIds = new Set(deferred.map(post => post.id));
		return {
			posts: posts.map(withHistory),
			resumed: pending.filter(post => !deferredIds.has(post.id)).map(withHistory),
			deferred,
		};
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

	async #accept(
		proxyActor: ProxyActor,
		post: TwitterPost,
		unresolved: TwitterAction[],
		audience: PostAudience,
		recipients: readonly string[],
	): Promise<Accepted> {
		const { mirroredPosts, twitterActions, references, now } = this.#deps;
		const edited = post.initialPostId !== post.id;
		// Fediverseから転送した投稿の取込防止
		if (twitterActions.existsByResultPostId(post.id)) return null;
		const existing = mirroredPosts.findByTwitterPostId(post.initialPostId) ?? mirroredPosts.findByTwitterPostId(post.id);
		if (existing !== undefined) return this.#acceptExisting(proxyActor, existing, post, audience);
		// 結果不明分と本文一致時はBridge自身の投稿と編集扱い
		const ownPostIndex = unresolved.findIndex(candidate => isLikelySamePost(candidate, post));
		const ownPost = unresolved[ownPostIndex];
		if (ownPost !== undefined) {
			unresolved.splice(ownPostIndex, 1);
			twitterActions.markSucceeded(ownPost.id, { resultTwitterPostId: post.id }, now());
			logger.info('Resolved unknown action {actionId} as Twitter post {twitterPostId}', { actionId: ownPost.id, twitterPostId: post.id });
			return null;
		}
		// Fediverseから転送した投稿のTwitter上の編集
		if (edited && twitterActions.existsByResultPostId(post.initialPostId)) return null;
		const skipReason = getMirrorSkipReason(post, proxyActor.twitterUserId, proxyActor.syncStartedAt, audience);
		if (skipReason !== null) {
			logger.debug('Skipped Twitter post {twitterPostId}: {reason}', { twitterPostId: post.id, reason: skipReason });
			return null;
		}
		const mirrored = mirroredPosts.startAndAdvanceCursor(
			{
				proxyActorId: proxyActor.id,
				twitterPostId: post.initialPostId,
				latestTwitterPostId: edited ? post.id : null,
				publishedAt: edited ? twitterPostIdInstant(post.initialPostId) : post.createdAt,
				audience,
				...(await references.toContent(post)),
			},
			recipients,
			now(),
		);
		return mirrored === null ? null : { kind: 'created', post: mirrored };
	}

	// 編集後の版の反映, 引用やリポストの対象として作成済みの投稿の配送開始
	async #acceptExisting(proxyActor: ProxyActor, existing: MirroredPost, post: TwitterPost, audience: PostAudience): Promise<Accepted> {
		const { mirroredPosts, references, now } = this.#deps;
		if (existing.proxyActorId !== proxyActor.id) return null;
		// 非公開化後の編集内容の公開配送防止
		if (existing.audience === 'public' && audience === 'limited') return null;
		let current = existing;
		if (compareTwitterPostIds(post.id, existing.latestTwitterPostId ?? existing.twitterPostId) > 0) {
			current = mirroredPosts.applyEdit(existing.id, post.id, await references.toContent(post), now()) ?? existing;
			if (current.status === 'update_pending') return { kind: 'edited', post: current };
		}
		if (current.status !== 'referenced' || audience !== 'public') return null;
		if (getMirrorSkipReason(post, proxyActor.twitterUserId, proxyActor.syncStartedAt, audience) !== null) return null;
		const promoted = mirroredPosts.promoteReferenced(current.id, post.id, now());
		return promoted === undefined ? null : { kind: 'created', post: promoted };
	}

	// リポスト時刻不明時は前回取得以降の出現分のみ
	async #acceptReposts(
		proxyActor: ProxyActor,
		posts: readonly TwitterPost[],
		audience: PostAudience,
		recipients: readonly string[],
	): Promise<MirroredRepost[]> {
		const { mirroredReposts, twitterActions, references, now } = this.#deps;
		const baseline = isRepostBaseline(proxyActor);
		const started: MirroredRepost[] = [];
		for (const post of posts.toReversed()) {
			const repost = post.repost;
			if (repost === null) continue;
			const key = repostKey(repost);
			if (key === null || repost.id === null) {
				logger.debug('Skipped repost {twitterPostId}: the original post ID is unknown', { twitterPostId: post.id });
				continue;
			}
			if (mirroredReposts.exists(proxyActor.id, key)) continue;
			const record = {
				proxyActorId: proxyActor.id,
				twitterPostId: key,
				audience,
				recipients: audience === 'limited' ? [...recipients] : [],
			};
			const beforeSync =
				repost.repostedAt === null
					? baseline
					: proxyActor.syncStartedAt === null || Temporal.Instant.compare(repost.repostedAt, proxyActor.syncStartedAt) < 0;
			// Fediverseから反映したリポストの折り返し防止
			const reflected = twitterActions.existsReflectedReaction('repost', proxyActor.twitterUserId, [key, repost.id]);
			if (beforeSync || reflected) {
				mirroredReposts.start({ ...record, objectId: null, status: 'skipped' }, now());
				continue;
			}
			const objectId = await references.resolve(repost.id, repost.post);
			if (objectId === null) {
				logger.debug('Skipped repost of Twitter post {twitterPostId}: the original is not available', { twitterPostId: key });
				continue;
			}
			const saved = mirroredReposts.start({ ...record, objectId, status: 'pending' }, now());
			if (saved !== null) started.push(saved);
		}
		return started;
	}

	// 送信待ちの間の編集を反映した最新の行で送信
	async #publish(proxyActor: ProxyActor, mirrored: MirroredPost): Promise<boolean> {
		const { mirroredPosts, fediverse, followers, now } = this.#deps;
		const current = mirroredPosts.find(mirrored.proxyActorId, mirrored.twitterPostId) ?? mirrored;
		// 削除済みは送信しない
		if ((current.status !== 'pending' && current.status !== 'update_pending') || current.deletedAt !== null) return false;
		const recipients = current.audience === 'limited' ? resolveLimitedRecipients(this.#deps, proxyActor, current) : undefined;
		try {
			if (current.status === 'update_pending') {
				await fediverse.publishPostUpdate(proxyActor, current, recipients);
			} else {
				await fediverse.publishPost(proxyActor, current, recipients);
			}
		} catch (error) {
			logger.error('Failed to enqueue delivery of {mirroredPostId}; it will be retried: {error}', { mirroredPostId: current.id, error });
			return false;
		}
		mirroredPosts.markDelivered(current, now(), snapshotDeliveryTargets(followers, proxyActor, recipients));
		return true;
	}

	async #announce(proxyActor: ProxyActor, repost: MirroredRepost): Promise<boolean> {
		const recipients = repost.audience === 'limited' ? this.#limitedRecipients(proxyActor, repost.recipients) : undefined;
		try {
			await this.#deps.fediverse.publishRepost(proxyActor, repost, recipients);
		} catch (error) {
			logger.error('Failed to enqueue delivery of repost {mirroredRepostId}; it will be retried: {error}', {
				mirroredRepostId: repost.id,
				error,
			});
			return false;
		}
		this.#deps.mirroredReposts.markDelivered(repost.id, this.#deps.now());
		return true;
	}

	// 配送先は宛先のうちフォロー中のアクター
	#limitedRecipients(proxyActor: ProxyActor, addressees: readonly string[]): LimitedRecipients {
		const inboxes = addressees.flatMap(actorId => {
			const follower = this.#deps.followers.find(proxyActor.id, actorId);
			return follower === undefined ? [] : [{ actorId: follower.actorId, inboxUrl: follower.inboxUrl }];
		});
		return { addressees, inboxes };
	}
}

function isNewPost(post: TwitterPost, cursor: string | null): boolean {
	return post.repost === null && compareTwitterPostIds(post.id, cursor ?? '0') > 0;
}

// リポスト元のIDが不明な時はnull
function repostKey(repost: TwitterRepost): string | null {
	return repost.post?.initialPostId ?? repost.id;
}

// 同期開始後に取得が完了していない状態
function isRepostBaseline(proxyActor: ProxyActor): boolean {
	const { repostsCheckedAt, syncStartedAt } = proxyActor;
	return repostsCheckedAt === null || syncStartedAt === null || Temporal.Instant.compare(repostsCheckedAt, syncStartedAt) < 0;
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
