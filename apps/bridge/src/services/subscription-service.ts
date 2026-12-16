import { getLogger } from '@logtape/logtape';
import { isRateLimited, TwitterClientError } from '../clients/twitter/errors.ts';
import { toProxyActorProfile } from '../entities/proxy-actor.ts';
import { ServiceError } from './errors.ts';
import { isSessionProblem, toSessionRef } from './twitter-account-service.ts';

import type { FediverseAccount } from '../entities/fediverse-account.ts';
import type { MirroredPost } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { SubscriptionWithProxyActor } from '../entities/subscription.ts';
import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { SubscriptionRepository } from '../repositories/subscription-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { FediverseGateway } from './fediverse-gateway.ts';
import type { TwitterGateway } from './twitter-gateway.ts';
import type { TwitterPublicGateway } from './twitter-public-gateway.ts';

const logger = getLogger(['rebird', 'subscription']);
const recentPostLimit = 20;

export type SubscriptionServiceDependencies = {
	subscriptions: SubscriptionRepository;
	proxyActors: ProxyActorRepository;
	followers: FollowerRepository;
	mirroredPosts: MirroredPostRepository;
	fediverseAccounts: FediverseAccountRepository;
	twitterAccounts: TwitterAccountRepository;
	twitter: Pick<TwitterGateway, 'findUserByScreenName'>;
	publicTwitter: Pick<TwitterPublicGateway, 'findProfile'>;
	fediverse: Pick<FediverseGateway, 'rejectFollower'>;
	now: () => Temporal.Instant;
};

export type SubscriptionView = SubscriptionWithProxyActor & {
	// 紐付け済みFediverseアカウントがProxy Actorをフォロー中か
	following: boolean;
};

export type SubscriptionDetail = SubscriptionView & { recentPosts: MirroredPost[] };

export class SubscriptionService {
	readonly #deps: SubscriptionServiceDependencies;

	constructor(deps: SubscriptionServiceDependencies) {
		this.#deps = deps;
	}

	list(userId: string): SubscriptionView[] {
		const account = this.#verifiedFediverseAccount(userId);
		return this.#deps.subscriptions.listByUser(userId).map(subscription => this.#toView(subscription, account));
	}

	getDetail(userId: string, id: string): SubscriptionDetail {
		const subscription = this.#require(userId, id);
		const account = this.#verifiedFediverseAccount(userId);
		return {
			...this.#toView(subscription, account),
			recentPosts: this.#deps.mirroredPosts.listRecentVisibleTo(subscription.proxyActorId, account?.actorId ?? null, recentPostLimit),
		};
	}

	async add(userId: string, screenName: string): Promise<SubscriptionView> {
		const { subscriptions, proxyActors, twitterAccounts, twitter, now } = this.#deps;
		const fediverseAccount = this.#verifiedFediverseAccount(userId);
		if (fediverseAccount === undefined) {
			throw new ServiceError('invalid_state', 'Link a fediverse account before adding subscriptions');
		}
		const twitterAccount = twitterAccounts.findByUserId(userId);
		if (twitterAccount?.status !== 'active') {
			throw new ServiceError('invalid_state', 'Sign in to Twitter before adding subscriptions');
		}

		let profile: Awaited<ReturnType<TwitterGateway['findUserByScreenName']>>;
		try {
			profile = await twitter.findUserByScreenName(toSessionRef(twitterAccount), screenName);
		} catch (error) {
			throw this.#twitterError(twitterAccount, error);
		}
		if (profile === null) {
			throw new ServiceError('not_found', 'The Twitter account does not exist');
		}

		const known = proxyActors.findByTwitterUserId(profile.id);
		let proxyActor = proxyActors.saveForTwitterUser(profile.id, profile.screenName);
		const subscription = subscriptions.create(userId, proxyActor.id, now());
		if (subscription === null) {
			throw new ServiceError('conflict', 'The Twitter account is already subscribed');
		}
		// 既存分のプロフィールはUpdate送信を伴う取得処理で同期
		if (known === undefined) proxyActor = (await this.#saveInitialProfile(proxyActor)) ?? proxyActor;
		return this.#toView({ ...subscription, proxyActor }, fediverseAccount);
	}

	// 取得失敗時は次回の取得処理で同期
	async #saveInitialProfile(proxyActor: ProxyActor): Promise<ProxyActor | undefined> {
		let profile: Awaited<ReturnType<TwitterPublicGateway['findProfile']>>;
		try {
			profile = await this.#deps.publicTwitter.findProfile(proxyActor.twitterUserId);
		} catch (error) {
			logger.warn('Could not fetch the Twitter profile of {proxyActorId}: {error}', { proxyActorId: proxyActor.id, error });
			return undefined;
		}
		if (profile === null) return undefined;
		return this.#deps.proxyActors.updateProfile(proxyActor.id, toProxyActorProfile(profile));
	}

	async remove(userId: string, id: string): Promise<void> {
		const { subscriptions, followers, fediverse } = this.#deps;
		const subscription = this.#require(userId, id);
		subscriptions.delete(subscription.id);
		const account = this.#verifiedFediverseAccount(userId);
		if (account === undefined) return;
		// 購読解除後の配信停止
		const follower = followers.find(subscription.proxyActorId, account.actorId);
		if (follower !== undefined) {
			followers.remove(subscription.proxyActorId, account.actorId);
			await fediverse.rejectFollower(subscription.proxyActor, follower);
		}
	}

	#toView(subscription: SubscriptionWithProxyActor, account: FediverseAccount | undefined): SubscriptionView {
		const following = account !== undefined && this.#deps.followers.find(subscription.proxyActorId, account.actorId) !== undefined;
		return { ...subscription, following };
	}

	#verifiedFediverseAccount(userId: string): FediverseAccount | undefined {
		const account = this.#deps.fediverseAccounts.findByUserId(userId);
		return account?.status === 'verified' ? account : undefined;
	}

	#require(userId: string, id: string): SubscriptionWithProxyActor {
		const subscription = this.#deps.subscriptions.findForUser(userId, id);
		if (subscription === undefined) {
			throw new ServiceError('not_found', 'Subscription not found');
		}
		return subscription;
	}

	#twitterError(account: TwitterAccount, error: unknown): unknown {
		if (isSessionProblem(error)) {
			this.#deps.twitterAccounts.markExpired(account.id, error.message, this.#deps.now());
			return new ServiceError('invalid_state', 'The Twitter session has expired; sign in again', { cause: error });
		}
		if (isRateLimited(error)) {
			return new ServiceError('too_many_requests', 'Twitter rate limit is exceeded; try again later', { cause: error });
		}
		if (error instanceof TwitterClientError) {
			return new ServiceError('twitter_unavailable', `Could not look up the Twitter account: ${error.kind}`, { cause: error });
		}
		return error;
	}
}
