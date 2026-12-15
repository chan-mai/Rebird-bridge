import { describe, expect, it } from 'vitest';
import { FedifyGateway, isReachedByFollowerDelivery } from '../../src/federation/gateway.ts';

import type { MirroredRepost } from '../../src/entities/mirrored-post.ts';
import type { ProxyActor } from '../../src/entities/proxy-actor.ts';
import type { BridgeFederation } from '../../src/federation/federation.ts';

const author = 'https://social.example/users/alice';
const target = (actorId: string) => ({ actorId, inboxUrl: `${actorId}/inbox`, sharedInboxUrl: null });

describe('isReachedByFollowerDelivery', () => {
	it('フォロワー全体への配送時, 対象がフォロワーの場合のみ配送済みとして扱う', () => {
		expect(isReachedByFollowerDelivery(author, 'followers', actorId => actorId === author)).toBe(true);
		expect(isReachedByFollowerDelivery(author, 'followers', () => false)).toBe(false);
	});

	it('配送先指定時, 対象が配送先に含まれる場合のみ配送済みとして扱う', () => {
		expect(isReachedByFollowerDelivery(author, [target('https://other.example/users/bob'), target(author)], () => false)).toBe(true);
		expect(isReachedByFollowerDelivery(author, [target('https://other.example/users/bob')], () => true)).toBe(false);
		expect(isReachedByFollowerDelivery(author, [], () => true)).toBe(false);
	});
});

describe('FedifyGateway.publishRepost', () => {
	const origin = 'https://bridge.example';
	const proxyActor = { id: 'proxy-1' } as ProxyActor;
	const repost = {
		id: 'repost-1',
		objectId: 'https://social.example/users/alice/statuses/1',
		audience: 'public',
		notifyActorId: author,
		notifyInboxUrl: `${author}/inbox`,
		createdAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
	} as MirroredRepost;

	// 使用するContextのメソッドのみの代替
	const send = async (followerIds: string[]) => {
		const recipients: unknown[] = [];
		const ctx = {
			getActorUri: (identifier: string) => new URL(`/actors/${identifier}`, origin),
			getFollowersUri: (identifier: string) => new URL(`/actors/${identifier}/followers`, origin),
			sendActivity: async (_sender: unknown, recipient: unknown) => {
				recipients.push(recipient === 'followers' ? 'followers' : (recipient as { id: URL }).id.href);
			},
		};
		const federation = { createContext: () => ctx } as unknown as BridgeFederation;
		const followers = { find: (_proxyActorId: string, actorId: string) => (followerIds.includes(actorId) ? ({} as never) : undefined) };
		await new FedifyGateway(federation, origin, followers).publishRepost(proxyActor, repost);
		return recipients;
	};

	it('通知先がフォロワーの場合はフォロワー配送のみ, フォロワーでない場合は通知先へ個別に配送', async () => {
		expect(await send([author])).toEqual(['followers']);
		expect(await send([])).toEqual(['followers', author]);
	});
});
