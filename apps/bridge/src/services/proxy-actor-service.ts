import { getLogger } from '@logtape/logtape';
import { toProxyActorProfile } from '../entities/proxy-actor.ts';

import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { TwitterPublicGateway } from './twitter-public-gateway.ts';

const logger = getLogger(['rebird', 'proxy-actor']);

// 存在しないか鍵アカウントだった照会の再照会抑止
const missingLookupTtl = Temporal.Duration.from({ minutes: 10 });
const missingLookupLimit = 10_000;

export type ProxyActorServiceDependencies = {
	proxyActors: ProxyActorRepository;
	publicTwitter: Pick<TwitterPublicGateway, 'findProfile' | 'findProfileByScreenName'>;
	now: () => Temporal.Instant;
};

export class ProxyActorService {
	readonly #deps: ProxyActorServiceDependencies;
	readonly #missing = new Map<string, Temporal.Instant>();

	constructor(deps: ProxyActorServiceDependencies) {
		this.#deps = deps;
	}

	// 未作成の公開アカウントは照会時に作成
	async resolveByUsername(username: string): Promise<ProxyActor | undefined> {
		const { proxyActors, publicTwitter, now } = this.#deps;
		const existing = proxyActors.findByUsername(username);
		if (existing !== undefined) return existing;
		const key = username.toLowerCase();
		const expiresAt = this.#missing.get(key);
		if (expiresAt !== undefined && Temporal.Instant.compare(now(), expiresAt) < 0) return undefined;

		let profile: Awaited<ReturnType<TwitterPublicGateway['findProfileByScreenName']>>;
		try {
			profile = await publicTwitter.findProfileByScreenName(username);
		} catch (error) {
			logger.warn('Could not look up the Twitter account {username}: {error}', { username, error });
			return undefined;
		}
		if (profile === null || profile.protected) {
			this.#rememberMissing(key);
			return undefined;
		}
		const renamed = proxyActors.findByTwitterUserId(profile.id);
		// screen name変更済みのProxy Actorは名前を更新
		const proxyActor = proxyActors.saveForTwitterUser(profile.id, profile.screenName);
		// 既存分のプロフィールはUpdate送信を伴う取得処理で同期
		if (renamed !== undefined) return proxyActor;
		return proxyActors.updateProfile(proxyActor.id, toProxyActorProfile(profile)) ?? proxyActor;
	}

	// 返信やいいねの送信元, 未作成の公開アカウントは作成
	async resolveByTwitterUserId(twitterUserId: string): Promise<ProxyActor | undefined> {
		const { proxyActors, publicTwitter, now } = this.#deps;
		const existing = proxyActors.findByTwitterUserId(twitterUserId);
		if (existing !== undefined) return existing;
		const key = `id:${twitterUserId}`;
		const expiresAt = this.#missing.get(key);
		if (expiresAt !== undefined && Temporal.Instant.compare(now(), expiresAt) < 0) return undefined;

		let profile: Awaited<ReturnType<TwitterPublicGateway['findProfile']>>;
		try {
			profile = await publicTwitter.findProfile(twitterUserId);
		} catch (error) {
			logger.warn('Could not look up the Twitter user {twitterUserId}: {error}', { twitterUserId, error });
			return undefined;
		}
		if (profile === null || profile.protected) {
			this.#rememberMissing(key);
			return undefined;
		}
		const proxyActor = proxyActors.saveForTwitterUser(profile.id, profile.screenName);
		return proxyActors.updateProfile(proxyActor.id, toProxyActorProfile(profile)) ?? proxyActor;
	}

	#rememberMissing(key: string): void {
		if (this.#missing.size >= missingLookupLimit) {
			const oldest = this.#missing.keys().next();
			if (oldest.done !== true) this.#missing.delete(oldest.value);
		}
		this.#missing.set(key, this.#deps.now().add(missingLookupTtl));
	}
}
