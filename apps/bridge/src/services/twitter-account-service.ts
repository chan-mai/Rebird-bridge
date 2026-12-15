import { randomUUID } from 'node:crypto';
import { getLogger } from '@logtape/logtape';
import { TwitterClientError } from '../clients/twitter/errors.ts';
import { ServiceError } from './errors.ts';

import type { TwitterAccount } from '../entities/twitter-account.ts';
import type { TwitterUser } from '../entities/twitter-post.ts';
import type { TwitterSessionCookies } from '../entities/twitter-session-cookies.ts';
import type { FediverseAccountRepository } from '../repositories/fediverse-account-repository.ts';
import type { TwitterAccountRepository } from '../repositories/twitter-account-repository.ts';
import type { TwitterGateway, TwitterLogin, TwitterLoginGateway, TwitterLoginState, TwitterSessionRef } from './twitter-gateway.ts';

const logger = getLogger(['rebird', 'twitter-account']);

export type TwitterAccountServiceDependencies = {
	twitterAccounts: TwitterAccountRepository;
	fediverseAccounts: FediverseAccountRepository;
	twitter: Pick<TwitterGateway, 'removeProfile' | 'importSession'>;
	logins: TwitterLoginGateway;
	now: () => Temporal.Instant;
};

export class TwitterAccountService {
	readonly #deps: TwitterAccountServiceDependencies;
	// 初回ログイン中はレコード未作成
	readonly #pendingAccountIds = new Map<string, string>();
	readonly #importingUserIds = new Set<string>();

	constructor(deps: TwitterAccountServiceDependencies) {
		this.#deps = deps;
	}

	get(userId: string): TwitterAccount | undefined {
		return this.#deps.twitterAccounts.findByUserId(userId);
	}

	startLogin(userId: string): TwitterLogin {
		const { twitterAccounts, logins } = this.#deps;
		this.#requireVerifiedFediverse(userId);
		if (this.#importingUserIds.has(userId)) {
			throw new ServiceError('invalid_state', 'Cookies are being imported');
		}
		const accountId = twitterAccounts.findByUserId(userId)?.id ?? this.#pendingAccountIds.get(userId) ?? randomUUID();
		this.#pendingAccountIds.set(userId, accountId);
		return logins.start(accountId, {
			onSignedIn: viewer => this.#saveSignedIn(userId, accountId, viewer),
			onClosed: state => this.#finishLogin(userId, accountId, state),
		});
	}

	async importSession(userId: string, cookies: TwitterSessionCookies): Promise<void> {
		const { twitterAccounts, twitter } = this.#deps;
		this.#requireVerifiedFediverse(userId);
		const status = this.findLogin(userId)?.state().status;
		if (status === 'waiting' || status === 'verifying' || this.#pendingAccountIds.has(userId) || this.#importingUserIds.has(userId)) {
			throw new ServiceError('invalid_state', 'Cancel the browser sign-in before importing cookies');
		}
		const existing = twitterAccounts.findByUserId(userId);
		const accountId = existing?.id ?? randomUUID();
		// 同時実行のログインと取り込みの排除
		this.#importingUserIds.add(userId);
		try {
			await twitter.importSession(accountId, cookies, viewer => this.#saveSignedIn(userId, accountId, viewer));
		} catch (error) {
			if (existing === undefined) await twitter.removeProfile(accountId);
			if (isSessionProblem(error)) {
				throw new ServiceError('twitter_session_invalid', 'The cookies are not signed in to a Twitter account', { cause: error });
			}
			throw error;
		} finally {
			this.#importingUserIds.delete(userId);
		}
	}

	findLogin(userId: string): TwitterLogin | undefined {
		const accountId = this.#deps.twitterAccounts.findByUserId(userId)?.id ?? this.#pendingAccountIds.get(userId);
		return accountId === undefined ? undefined : this.#deps.logins.find(accountId);
	}

	async signOut(userId: string): Promise<void> {
		const { twitterAccounts, twitter } = this.#deps;
		const account = twitterAccounts.findByUserId(userId);
		if (account === undefined) {
			throw new ServiceError('not_found', 'No Twitter account is signed in');
		}
		await this.#deps.logins.find(account.id)?.cancel();
		twitterAccounts.delete(account.id);
		await twitter.removeProfile(account.id);
	}

	#requireVerifiedFediverse(userId: string): void {
		if (this.#deps.fediverseAccounts.findByUserId(userId)?.status !== 'verified') {
			throw new ServiceError('invalid_state', 'Link a fediverse account before signing in to Twitter');
		}
	}

	async #saveSignedIn(userId: string, accountId: string, viewer: TwitterUser): Promise<void> {
		const { twitterAccounts, now } = this.#deps;
		const other = twitterAccounts.findByTwitterUserId(viewer.id);
		if (other !== undefined && other.userId !== userId) {
			throw new ServiceError('conflict', 'This Twitter account is already used by another user');
		}
		twitterAccounts.saveSignedIn({ id: accountId, userId, twitterUserId: viewer.id, screenName: viewer.screenName }, now());
		logger.info('Signed in to Twitter account {twitterUserId} for user {userId}', { twitterUserId: viewer.id, userId });
	}

	async #finishLogin(userId: string, accountId: string, state: TwitterLoginState): Promise<void> {
		const { twitterAccounts, twitter, now } = this.#deps;
		if (this.#pendingAccountIds.get(userId) === accountId) this.#pendingAccountIds.delete(userId);
		if (state.status === 'completed') return;
		const account = twitterAccounts.findById(accountId);
		if (account === undefined) {
			// 未保存のログイン情報の削除
			await twitter.removeProfile(accountId);
		} else {
			// 開始時にCookieを消去済み
			twitterAccounts.markExpired(accountId, 'Sign-in was not completed', now());
		}
	}
}

export function toSessionRef(account: TwitterAccount): TwitterSessionRef {
	return { accountId: account.id, twitterUserId: account.twitterUserId };
}

// 再ログインが必要なエラー
export function isSessionProblem(error: unknown): error is TwitterClientError {
	return error instanceof TwitterClientError && (error.kind === 'session_expired' || error.kind === 'account_mismatch');
}
