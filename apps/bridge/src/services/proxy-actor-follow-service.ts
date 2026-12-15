import { getLogger } from '@logtape/logtape';

import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { SubscriptionRepository } from '../repositories/subscription-repository.ts';
import type { FediverseGateway, RemoteActor } from './fediverse-gateway.ts';

const logger = getLogger(['rebird', 'proxy-actor-follow']);

// 同じアクターへの案内DMの再送間隔
const invitationInterval = Temporal.Duration.from({ hours: 24 });
const invitationHistoryLimit = 10_000;

export type ProxyActorFollowDependencies = {
	proxyActors: ProxyActorRepository;
	subscriptions: SubscriptionRepository;
	followers: FollowerRepository;
	fediverseAccounts: FediverseAccountRepository;
	fediverse: Pick<FediverseGateway, 'sendDirectMessage'>;
	// 案内DMに記載する管理UIのURL
	webOrigin: string;
	now: () => Temporal.Instant;
};

export type IncomingFollow = {
	proxyActorId: string;
	actorId: string;
	inboxUrl: string;
	sharedInboxUrl: string | null;
	followActivityId: string;
};

export type FollowDecision = { outcome: 'accepted' } | { outcome: 'rejected'; reason: 'unknown_proxy_actor' | 'not_linked' };

export class ProxyActorFollowService {
	readonly #deps: ProxyActorFollowDependencies;
	readonly #invitedAt = new Map<string, Temporal.Instant>();

	constructor(deps: ProxyActorFollowDependencies) {
		this.#deps = deps;
	}

	// 利用者の認証済みアカウントのみ承認, 購読へ追加
	decide(follow: IncomingFollow): FollowDecision {
		const { proxyActors, subscriptions, followers, fediverseAccounts, now } = this.#deps;
		const proxyActor = proxyActors.findById(follow.proxyActorId);
		if (proxyActor === undefined) return { outcome: 'rejected', reason: 'unknown_proxy_actor' };
		const account = fediverseAccounts.findVerifiedByActorId(follow.actorId);
		if (account === undefined) return { outcome: 'rejected', reason: 'not_linked' };
		subscriptions.create(account.userId, proxyActor.id, now());
		followers.save({
			proxyActorId: proxyActor.id,
			actorId: follow.actorId,
			inboxUrl: follow.inboxUrl,
			sharedInboxUrl: follow.sharedInboxUrl,
			followActivityId: follow.followActivityId,
		});
		return { outcome: 'accepted' };
	}

	async inviteToSignUp(actor: RemoteActor): Promise<void> {
		const now = this.#deps.now();
		const invitedAt = this.#invitedAt.get(actor.id);
		if (invitedAt !== undefined && Temporal.Instant.compare(now, invitedAt.add(invitationInterval)) < 0) return;
		this.#rememberInvitation(actor.id, now);
		try {
			await this.#deps.fediverse.sendDirectMessage(actor, invitationMessage(this.#deps.webOrigin));
		} catch (error) {
			logger.warn('Could not send the sign-up invitation to {actorId}: {error}', { actorId: actor.id, error });
		}
	}

	#rememberInvitation(actorId: string, now: Temporal.Instant): void {
		this.#invitedAt.delete(actorId);
		if (this.#invitedAt.size >= invitationHistoryLimit) {
			const oldest = this.#invitedAt.keys().next();
			if (oldest.done !== true) this.#invitedAt.delete(oldest.value);
		}
		this.#invitedAt.set(actorId, now);
	}
}

function invitationMessage(webOrigin: string): string {
	return [
		'このFediverseアカウントはRebird Bridgeに紐付けられていないため、フォローを承認できませんでした。',
		'次のURLでRebird Bridgeのアカウントを作成し、このFediverseアカウントを紐付けてからフォローしてください。',
		webOrigin,
	].join('\n');
}
