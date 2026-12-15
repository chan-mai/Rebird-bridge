import { randomUUID } from 'node:crypto';
import { getLogger } from '@logtape/logtape';
import { canResendVerification, checkVerificationCode, issueVerificationCode, verificationCodeTtl } from '../entities/fediverse-account.ts';
import { ServiceError, isUniqueConstraintError } from './errors.ts';

import type { FediverseAccount } from '../entities/fediverse-account.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { FediverseGateway, RemoteActor } from './fediverse-gateway.ts';

const logger = getLogger(['rebird', 'fediverse-account']);

export type FediverseAccountServiceDependencies = {
	fediverseAccounts: FediverseAccountRepository;
	followers: FollowerRepository;
	proxyActors: ProxyActorRepository;
	fediverse: Pick<FediverseGateway, 'resolveActor' | 'sendDirectMessage' | 'follow' | 'unfollow' | 'rejectFollower'>;
	now: () => Temporal.Instant;
};

export class FediverseAccountService {
	readonly #deps: FediverseAccountServiceDependencies;

	constructor(deps: FediverseAccountServiceDependencies) {
		this.#deps = deps;
	}

	get(userId: string): FediverseAccount | undefined {
		return this.#deps.fediverseAccounts.findByUserId(userId);
	}

	async link(userId: string, handle: string): Promise<FediverseAccount> {
		const { fediverseAccounts, fediverse, now } = this.#deps;
		const existing = fediverseAccounts.findByUserId(userId);
		if (existing?.status === 'verified') {
			throw new ServiceError('invalid_state', 'Unlink the current fediverse account first');
		}
		// 宛先変更による連続送信の制限
		if (existing !== undefined && !canResendVerification(existing, now())) {
			throw new ServiceError('too_many_requests', 'Wait a minute before requesting another verification code');
		}
		const actor = await fediverse.resolveActor(handle);
		if (fediverseAccounts.findVerifiedByActorId(actor.id) !== undefined) {
			throw new ServiceError('conflict', 'The fediverse account is already linked by another user');
		}
		const sentAt = now();
		const code = issueVerificationCode(sentAt);
		const saved = fediverseAccounts.savePending({
			id: randomUUID(),
			userId,
			actorId: actor.id,
			handle: actor.handle,
			inboxUrl: actor.inboxUrl,
			verificationCodeHash: code.hash,
			verificationSentAt: sentAt,
			verificationExpiresAt: code.expiresAt,
		});
		if (!saved) {
			throw new ServiceError('invalid_state', 'Unlink the current fediverse account first');
		}
		await fediverse.sendDirectMessage(actor, verificationMessage(code.code));
		return this.#require(userId);
	}

	async resendCode(userId: string): Promise<FediverseAccount> {
		const { fediverseAccounts, fediverse, now } = this.#deps;
		const account = this.#requirePending(userId);
		const sentAt = now();
		if (!canResendVerification(account, sentAt)) {
			throw new ServiceError('too_many_requests', 'Wait a minute before requesting another verification code');
		}
		const code = issueVerificationCode(sentAt);
		fediverseAccounts.update(account.id, {
			verificationCodeHash: code.hash,
			verificationSentAt: sentAt,
			verificationExpiresAt: code.expiresAt,
			verificationAttempts: 0,
		});
		await fediverse.sendDirectMessage(toRemoteActor(account), verificationMessage(code.code));
		return this.#require(userId);
	}

	verify(userId: string, code: string): FediverseAccount {
		const { fediverseAccounts, now } = this.#deps;
		const account = this.#requirePending(userId);
		const result = checkVerificationCode(account, code, now());
		switch (result) {
			case 'too_many_attempts':
				throw new ServiceError('too_many_requests', 'Too many failed attempts; request a new verification code');
			case 'expired':
				throw new ServiceError('verification_failed', 'The verification code has expired; request a new one');
			case 'invalid':
				fediverseAccounts.incrementVerificationAttempts(account.id);
				throw new ServiceError('verification_failed', 'The verification code is incorrect');
			case 'verified':
				break;
		}
		try {
			if (!fediverseAccounts.markVerifiedIfPending(account.id, now())) {
				throw new ServiceError('invalid_state', 'The fediverse account is no longer awaiting verification');
			}
		} catch (error) {
			if (isUniqueConstraintError(error)) {
				throw new ServiceError('conflict', 'The fediverse account is already linked by another user', { cause: error });
			}
			throw error;
		}
		logger.info('Verified fediverse account {actorId} for user {userId}', { actorId: account.actorId, userId });
		return this.#require(userId);
	}

	// システムアクタのFollowで投稿受信, 無効化時もFollow維持で再通知防止
	async setForwarding(userId: string, enabled: boolean): Promise<FediverseAccount> {
		const { fediverseAccounts, fediverse, now } = this.#deps;
		const account = this.#requireVerified(userId);
		if (enabled === account.forwardPosts) return account;
		if (!enabled) {
			fediverseAccounts.update(account.id, { forwardPosts: false, forwardStartedAt: null });
		} else if (isFollowing(account)) {
			fediverseAccounts.update(account.id, { forwardPosts: true, forwardStartedAt: now() });
		} else {
			const followActivityId = await fediverse.follow(toRemoteActor(account));
			fediverseAccounts.update(account.id, { forwardPosts: true, forwardStartedAt: now(), followState: 'requested', followActivityId });
		}
		return this.#require(userId);
	}

	async unlink(userId: string): Promise<void> {
		const { fediverseAccounts, followers, proxyActors, fediverse } = this.#deps;
		const account = fediverseAccounts.findByUserId(userId);
		if (account === undefined) {
			throw new ServiceError('not_found', 'No fediverse account is linked');
		}
		if (account.status === 'verified') {
			await this.#unfollow(account);
			// 紐付け解除後の配信停止
			for (const follower of followers.listByActor(account.actorId)) {
				const proxyActor = proxyActors.findById(follower.proxyActorId);
				followers.remove(follower.proxyActorId, follower.actorId);
				if (proxyActor !== undefined) await fediverse.rejectFollower(proxyActor, follower);
			}
		}
		fediverseAccounts.delete(account.id);
	}

	recordFollowResponse(followActivityId: string, responderActorId: string, accepted: boolean): void {
		const account = this.#deps.fediverseAccounts.findByFollowActivityId(followActivityId);
		if (account === undefined || account.actorId !== responderActorId) return;
		this.#deps.fediverseAccounts.update(account.id, { followState: accepted ? 'accepted' : 'rejected' });
	}

	async #unfollow(account: FediverseAccount): Promise<void> {
		if (isFollowing(account) && account.followActivityId !== null) {
			await this.#deps.fediverse.unfollow(toRemoteActor(account), account.followActivityId);
		}
	}

	#require(userId: string): FediverseAccount {
		const account = this.#deps.fediverseAccounts.findByUserId(userId);
		if (account === undefined) {
			throw new ServiceError('not_found', 'No fediverse account is linked');
		}
		return account;
	}

	#requirePending(userId: string): FediverseAccount {
		const account = this.#require(userId);
		if (account.status !== 'pending_verification') {
			throw new ServiceError('invalid_state', 'The fediverse account is already verified');
		}
		return account;
	}

	#requireVerified(userId: string): FediverseAccount {
		const account = this.#require(userId);
		if (account.status !== 'verified') {
			throw new ServiceError('invalid_state', 'The fediverse account is not verified yet');
		}
		return account;
	}
}

function toRemoteActor(account: FediverseAccount): RemoteActor {
	return { id: account.actorId, handle: account.handle, inboxUrl: account.inboxUrl };
}

function verificationMessage(code: string): string {
	const minutes = verificationCodeTtl.total('minutes');
	return `Rebird Bridgeの認証コード: ${code}\nRebird Bridgeの画面で${minutes}分以内に入力してください。心当たりがない場合はこのメッセージを無視してください。`;
}

function isFollowing(account: FediverseAccount): boolean {
	return account.followActivityId !== null && (account.followState === 'requested' || account.followState === 'accepted');
}
