import { createFederation, exportJwk, generateCryptoKeyPair, importJwk } from '@fedify/fedify';
import { Application, Endpoints, Image, Note, Service } from '@fedify/vocab';
import * as v from 'valibot';
import { isFetchable } from '../entities/mirrored-post.ts';
import { textToHtml } from './note-content.ts';
import { buildNote } from './notes.ts';

import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { FollowerRepository } from '../repositories/follower-repository.ts';
import type { MirroredPostRepository } from '../repositories/mirrored-post-repository.ts';
import type { ActorKeyPairRecord, NewActorKeyPair, ProxyActorRepository } from '../repositories/proxy-actor-repository.ts';
import type { ProxyActorService } from '../services/proxy-actor-service.ts';
import type { Context, Federation, InboxListenerSetters, KvStore, MessageQueue } from '@fedify/fedify';
import type { webcrypto } from 'node:crypto';

export type BridgeFederation = Federation<void>;
export type BridgeInboxListeners = InboxListenerSetters<void>;

export type BridgeFederationDependencies = {
	kv: KvStore;
	queue: MessageQueue;
	origin: string;
	proxyActors: ProxyActorRepository;
	followers: FollowerRepository;
	mirroredPosts: MirroredPostRepository;
	proxyActorLookup: Pick<ProxyActorService, 'resolveByUsername'>;
};

export const paths = {
	actor: '/actors/{identifier}',
	inbox: '/actors/{identifier}/inbox',
	sharedInbox: '/inbox',
	followers: '/actors/{identifier}/followers',
	post: '/actors/{identifier}/posts/{twitterPostId}',
	// Twitterへのリダイレクト, Fedify外のルート
	profile: '/actors/:identifier/profile',
} as const;

// UUIDのProxy Actor IDと衝突しない値
export const systemActorIdentifier = 'system';
// Twitterのスクリーンネームに使えない文字を含む
export const systemActorUsername = 'rebird.bridge';

const keyAlgorithms = ['RSASSA-PKCS1-v1_5', 'Ed25519'] as const;

const jwkSchema = v.looseObject({ kty: v.string() });

// 受信処理はService生成後にinboxListenersへ登録
export function createBridgeFederation(deps: BridgeFederationDependencies): {
	federation: BridgeFederation;
	inboxListeners: BridgeInboxListeners;
} {
	const { proxyActors, followers, mirroredPosts } = deps;
	const federation = createFederation<void>({
		kv: deps.kv,
		queue: deps.queue,
		origin: deps.origin,
		manuallyStartQueue: true,
	});

	const actorExists = (identifier: string) => identifier === systemActorIdentifier || proxyActors.findById(identifier) !== undefined;

	federation
		.setActorDispatcher(paths.actor, async (ctx, identifier) => {
			if (identifier === systemActorIdentifier) {
				const keyPairs = await ctx.getActorKeyPairs(identifier);
				return new Application({
					id: ctx.getActorUri(identifier),
					preferredUsername: systemActorUsername,
					name: 'Rebird Bridge',
					summary: 'Sends verification codes and receives posts to bridge to Twitter.',
					inbox: ctx.getInboxUri(identifier),
					endpoints: new Endpoints({ sharedInbox: ctx.getInboxUri() }),
					manuallyApprovesFollowers: true,
					publicKey: keyPairs[0]?.cryptographicKey ?? null,
					assertionMethods: keyPairs.map(keyPair => keyPair.multikey),
				});
			}
			const actor = proxyActors.findById(identifier);
			if (actor === undefined) return null;
			return buildProxyActor(ctx, actor);
		})
		.mapHandle(async (_ctx, username) =>
			username === systemActorUsername ? systemActorIdentifier : ((await deps.proxyActorLookup.resolveByUsername(username))?.id ?? null),
		)
		.setKeyPairsDispatcher(async (_ctx, identifier) => {
			if (!actorExists(identifier)) return [];
			let records = proxyActors.findKeyPairs(identifier);
			if (records.length < keyAlgorithms.length) {
				records = proxyActors.saveKeyPairsIfAbsent(identifier, await generateKeyPairs());
			}
			const ordered = keyAlgorithms.flatMap(algorithm => records.filter(record => record.algorithm === algorithm));
			return Promise.all(ordered.map(importKeyPair));
		});

	federation
		.setFollowersDispatcher(paths.followers, (_ctx, identifier) => {
			if (proxyActors.findById(identifier) === undefined) return null;
			const items = followers.listByProxyActor(identifier).map(follower => ({
				id: new URL(follower.actorId),
				inboxId: new URL(follower.inboxUrl),
				endpoints: { sharedInbox: follower.sharedInboxUrl === null ? null : new URL(follower.sharedInboxUrl) },
			}));
			return { items };
		})
		.setCounter((_ctx, identifier) => followers.countByProxyActor(identifier));

	federation
		.setObjectDispatcher(Note, paths.post, (ctx, values) => {
			const actor = proxyActors.findById(values.identifier);
			if (actor === undefined) return null;
			const mirrored = mirroredPosts.find(actor.id, values.twitterPostId);
			if (mirrored === undefined || !isFetchable(mirrored)) return null;
			return buildNote(ctx, actor, mirrored, mirroredPosts.listRecipients(mirrored.id));
		})
		// limited投稿は宛先アクターの署名付き取得のみ
		.authorize(async (ctx, values) => {
			const mirrored = mirroredPosts.find(values.identifier, values.twitterPostId);
			if (mirrored === undefined || mirrored.audience === 'public') return true;
			const owner = await ctx.getSignedKeyOwner();
			return owner?.id != null && mirroredPosts.listRecipients(mirrored.id).includes(owner.id.href);
		});

	const inboxListeners = federation.setInboxListeners(paths.inbox, paths.sharedInbox);

	return { federation, inboxListeners };
}

export const proxyActorBioHeader = 'Tweets bridged from Twitter by Rebird Bridge.';

export async function buildProxyActor(ctx: Context<void>, actor: ProxyActor): Promise<Service> {
	const keyPairs = await ctx.getActorKeyPairs(actor.id);
	const bio = actor.bio === null || actor.bio === '' ? proxyActorBioHeader : `${proxyActorBioHeader}\n${actor.bio}`;
	return new Service({
		id: ctx.getActorUri(actor.id),
		preferredUsername: actor.username,
		name: actor.displayName ?? `${actor.username} (Twitter)`,
		summary: textToHtml(bio),
		icon: actor.avatarUrl === null ? null : new Image({ url: new URL(actor.avatarUrl) }),
		image: actor.bannerUrl === null ? null : new Image({ url: new URL(actor.bannerUrl) }),
		// Misskeyはid同一ホストのurlのみ更新可
		url: new URL(paths.profile.replace(':identifier', encodeURIComponent(actor.id)), ctx.canonicalOrigin),
		inbox: ctx.getInboxUri(actor.id),
		endpoints: new Endpoints({ sharedInbox: ctx.getInboxUri() }),
		followers: ctx.getFollowersUri(actor.id),
		// 購読者以外のFollowはReject
		manuallyApprovesFollowers: true,
		publicKey: keyPairs[0]?.cryptographicKey ?? null,
		assertionMethods: keyPairs.map(keyPair => keyPair.multikey),
	});
}

async function generateKeyPairs(): Promise<NewActorKeyPair[]> {
	return Promise.all(
		keyAlgorithms.map(async algorithm => {
			const keyPair = await generateCryptoKeyPair(algorithm);
			return {
				algorithm,
				privateKeyJwk: JSON.stringify(await exportJwk(keyPair.privateKey)),
				publicKeyJwk: JSON.stringify(await exportJwk(keyPair.publicKey)),
			};
		}),
	);
}

async function importKeyPair(record: ActorKeyPairRecord): Promise<webcrypto.CryptoKeyPair> {
	const privateJwk: webcrypto.JsonWebKey = v.parse(jwkSchema, JSON.parse(record.privateKeyJwk));
	const publicJwk: webcrypto.JsonWebKey = v.parse(jwkSchema, JSON.parse(record.publicKeyJwk));
	return {
		privateKey: await importJwk(privateJwk, 'private'),
		publicKey: await importJwk(publicJwk, 'public'),
	};
}
