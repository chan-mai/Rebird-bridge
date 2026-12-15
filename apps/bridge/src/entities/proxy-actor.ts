import type { proxyActors } from '../db/schema.ts';
import type { TwitterPublicProfile } from './twitter-post.ts';

export type ProxyActor = typeof proxyActors.$inferSelect;

export type ProxyActorProfile = Pick<ProxyActor, 'displayName' | 'bio' | 'avatarUrl' | 'bannerUrl' | 'twitterProtected' | 'actorRevision'>;

// Actor表現の変更時に加算, 既存フォロワーへUpdate再送
export const currentProxyActorRevision = 1;

export function twitterProfileUrl(twitterUserId: string): URL {
	return new URL(`https://x.com/i/user/${encodeURIComponent(twitterUserId)}`);
}

export function toProxyActorProfile(profile: TwitterPublicProfile): ProxyActorProfile {
	return {
		displayName: profile.name,
		bio: profile.description,
		avatarUrl: profile.avatarUrl,
		bannerUrl: profile.bannerUrl,
		twitterProtected: profile.protected,
		actorRevision: currentProxyActorRevision,
	};
}
