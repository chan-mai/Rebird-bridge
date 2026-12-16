import { InProcessMessageQueue, MemoryKvStore } from '@fedify/fedify';
import { Mention } from '@fedify/vocab';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPublicApp } from '../../src/app.ts';
import { createBridgeFederation } from '../../src/federation/federation.ts';
import { buildNote } from '../../src/federation/notes.ts';
import { ProxyActorService } from '../../src/services/proxy-actor-service.ts';
import { createTestRepositories } from '../support/database.ts';
import { FakePublicTwitter, publicProfile } from '../support/fakes.ts';

import type { BridgeFederation } from '../../src/federation/federation.ts';
import type { TestRepositories } from '../support/database.ts';
import type { Hono } from 'hono';

const origin = 'https://bridge.example';
const noContent = {
	latestTwitterPostId: null,
	media: [],
	sensitive: false,
	quoteTwitterPostId: null,
	quoteObjectId: null,
	editedAt: null,
};

describe('public ActivityPub app', () => {
	let repositories: TestRepositories;
	let app: Hono;
	let federation: BridgeFederation;
	let publicTwitter: FakePublicTwitter;
	let actorId: string;

	beforeEach(() => {
		repositories = createTestRepositories();
		actorId = repositories.proxyActors.saveForTwitterUser('1234567890', 'rebird_test').id;
		publicTwitter = new FakePublicTwitter();
		const proxyActorLookup = new ProxyActorService({ ...repositories, publicTwitter, now: () => Temporal.Now.instant() });
		({ federation } = createBridgeFederation({
			kv: new MemoryKvStore(),
			queue: new InProcessMessageQueue(),
			origin,
			proxyActors: repositories.proxyActors,
			followers: repositories.followers,
			mirroredPosts: repositories.mirroredPosts,
			proxyActorLookup,
		}));
		app = createPublicApp(federation, { proxyActors: repositories.proxyActors });
	});

	afterEach(() => repositories.close());

	it('WebFingerでusernameから代理Actorを解決', async () => {
		const response = await app.request(`${origin}/.well-known/webfinger?resource=acct:rebird_test@bridge.example`);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			subject: 'acct:rebird_test@bridge.example',
			links: expect.arrayContaining([expect.objectContaining({ rel: 'self', href: `${origin}/actors/${actorId}` })]),
		});
	});

	it('WebFingerで照会された未作成の公開アカウントは代理Actorを作成, 鍵アカウントは404', async () => {
		publicTwitter.profiles.set('42', publicProfile({ id: '42', screenName: 'Public_User' }));
		publicTwitter.profiles.set('43', publicProfile({ id: '43', screenName: 'locked', protected: true }));
		const webfinger = (name: string) => app.request(`${origin}/.well-known/webfinger?resource=acct:${name}@bridge.example`);

		const created = await webfinger('public_user');

		expect(created.status).toBe(200);
		const proxyActor = repositories.proxyActors.findByTwitterUserId('42');
		expect(proxyActor?.username).toBe('Public_User');
		expect(await created.json()).toMatchObject({
			links: expect.arrayContaining([expect.objectContaining({ rel: 'self', href: `${origin}/actors/${proxyActor?.id}` })]),
		});
		expect((await webfinger('locked')).status).toBe(404);
		expect((await webfinger('nobody')).status).toBe(404);
		expect(repositories.proxyActors.findByTwitterUserId('43')).toBeUndefined();
		// 不在の照会結果は一定時間再利用
		await webfinger('nobody');
		expect(publicTwitter.screenNameLookups.filter(name => name === 'nobody')).toHaveLength(1);
	});

	it('代理Actorを公開鍵付きで返却, 鍵は永続化して再利用', async () => {
		const fetchActor = async () =>
			(await app.request(`${origin}/actors/${actorId}`, { headers: { accept: 'application/activity+json' } })).json();

		const first: unknown = await fetchActor();
		const second: unknown = await fetchActor();

		expect(first).toMatchObject({ type: 'Service', preferredUsername: 'rebird_test', inbox: `${origin}/actors/${actorId}/inbox` });
		expect(first).toHaveProperty('publicKey.publicKeyPem');
		expect(second).toEqual(first);
		expect(repositories.proxyActors.findKeyPairs(actorId)).toHaveLength(2);
	});

	it('署名のないInbox要求を401で拒否', async () => {
		const response = await app.request(`${origin}/actors/${actorId}/inbox`, {
			method: 'POST',
			headers: { 'content-type': 'application/activity+json' },
			body: JSON.stringify({
				'@context': 'https://www.w3.org/ns/activitystreams',
				id: 'https://evil.example/activities/1',
				type: 'Create',
				actor: 'https://social.example/users/alice',
				object: { id: 'https://social.example/notes/1', type: 'Note', content: 'rebird-AAAAAAAAAAAA' },
			}),
		});

		expect(response.status).toBe(401);
	});

	it('配送済みかつTwitter上で未削除の転送投稿だけをNoteとして返却', async () => {
		const now = Temporal.Instant.from('2026-12-14T12:00:00Z');
		const fetchNote = (twitterPostId: string) =>
			app.request(`${origin}/actors/${actorId}/posts/${twitterPostId}`, { headers: { accept: 'application/activity+json' } });
		const delivered = repositories.mirroredPosts.startAndAdvanceCursor(
			{ proxyActorId: actorId, twitterPostId: '100', text: 'hello https://example.com', publishedAt: now, audience: 'public' },
			[],
			now,
		);
		repositories.mirroredPosts.startAndAdvanceCursor(
			{ proxyActorId: actorId, twitterPostId: '200', text: 'pending', publishedAt: now, audience: 'public' },
			[],
			now,
		);
		if (delivered === null) throw new Error('Mirrored post was not created');
		repositories.mirroredPosts.markDelivered(delivered, now);
		repositories.mirroredPosts.saveReferenced({ proxyActorId: actorId, twitterPostId: '400', text: 'quoted', publishedAt: now }, now);

		const response = await fetchNote('100');

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			type: 'Note',
			id: `${origin}/actors/${actorId}/posts/100`,
			attributedTo: `${origin}/actors/${actorId}`,
			url: 'https://x.com/i/status/100',
		});
		expect((await fetchNote('200')).status).toBe(404);
		expect((await fetchNote('300')).status).toBe(404);
		// 引用とリポストの対象として作成した投稿
		expect((await fetchNote('400')).status).toBe(200);

		repositories.mirroredPosts.markDeleted(delivered.id, now);

		expect((await fetchNote('100')).status).toBe(404);
	});

	it('代理Actorにプロフィールを反映, bioの先頭に説明文', async () => {
		repositories.proxyActors.updateProfile(actorId, {
			displayName: 'Rebird',
			bio: 'line1\nline2',
			avatarUrl: 'https://pbs.twimg.com/profile_images/1/a_400x400.jpg',
			bannerUrl: 'https://pbs.twimg.com/profile_banners/1/2/1500x500',
			twitterProtected: false,
			actorRevision: 1,
		});

		const response = await app.request(`${origin}/actors/${actorId}`, { headers: { accept: 'application/activity+json' } });

		expect(await response.json()).toMatchObject({
			name: 'Rebird',
			summary: '<p>Tweets bridged from Twitter by Rebird Bridge.<br>line1<br>line2</p>',
			icon: { type: 'Image', url: 'https://pbs.twimg.com/profile_images/1/a_400x400.jpg' },
			image: { type: 'Image', url: 'https://pbs.twimg.com/profile_banners/1/2/1500x500' },
		});
	});

	it('代理Actorのurlは同一ホスト, そこからTwitterのプロフィールへリダイレクト', async () => {
		const actor = await app.request(`${origin}/actors/${actorId}`, { headers: { accept: 'application/activity+json' } });
		const profileUrl = `${origin}/actors/${actorId}/profile`;

		expect(await actor.json()).toMatchObject({ url: profileUrl });
		const redirect = await app.request(profileUrl);
		expect(redirect.status).toBe(302);
		expect(redirect.headers.get('location')).toBe('https://x.com/i/user/1234567890');
		expect((await app.request(`${origin}/actors/unknown/profile`)).status).toBe(404);
	});

	it('リバースプロキシからのHTTP転送時も代理Actorのurlは公開オリジン', async () => {
		const actor = await app.request(`http://127.0.0.1:8080/actors/${actorId}`, { headers: { accept: 'application/activity+json' } });

		expect(await actor.json()).toMatchObject({ id: `${origin}/actors/${actorId}`, url: `${origin}/actors/${actorId}/profile` });
	});

	it('宛先限定の転送投稿は署名のない取得を拒否', async () => {
		const now = Temporal.Instant.from('2026-12-14T12:00:00Z');
		const limited = repositories.mirroredPosts.startAndAdvanceCursor(
			{ proxyActorId: actorId, twitterPostId: '100', text: 'protected', publishedAt: now, audience: 'limited' },
			['https://social.example/users/alice'],
			now,
		);
		if (limited === null) throw new Error('Mirrored post was not created');
		repositories.mirroredPosts.markDelivered(limited, now);

		const response = await app.request(`${origin}/actors/${actorId}/posts/100`, { headers: { accept: 'application/activity+json' } });

		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain('protected');
	});

	it('宛先限定のNoteは公開コレクションとフォロワーコレクションを宛先に含めない', () => {
		const ctx = federation.createContext(new URL(origin));
		const actor = repositories.proxyActors.findById(actorId);
		if (actor === undefined) throw new Error('Proxy actor is missing');
		const post = {
			id: 'post',
			proxyActorId: actorId,
			twitterPostId: '100',
			text: 'text',
			...noContent,
			status: 'delivered',
			publishedAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
			replyToObjectId: null,
			replyToActorId: null,
			replyToActorHandle: null,
			replyToInboxUrl: null,
			deletionSuspectedAt: null,
			deletedAt: null,
			deletionDeliveredAt: null,
			existenceCheckedAt: null,
			createdAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
			updatedAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
		} as const;

		const limited = buildNote(ctx, actor, { ...post, audience: 'limited' }, ['https://social.example/users/alice']);
		const publicNote = buildNote(ctx, actor, { ...post, audience: 'public' }, []);

		expect(limited.toIds.map(id => id.href)).toEqual(['https://social.example/users/alice']);
		expect(limited.ccIds).toEqual([]);
		expect(publicNote.toIds.map(id => id.href)).toEqual(['https://www.w3.org/ns/activitystreams#Public']);
		expect(publicNote.ccIds.map(id => id.href)).toEqual([`${origin}/actors/${actorId}/followers`]);
	});

	it('Twitter上の返信を返信先Noteへの返信として表現する', async () => {
		const ctx = federation.createContext(new URL(origin));
		const actor = repositories.proxyActors.findById(actorId);
		if (actor === undefined) throw new Error('Proxy actor is missing');
		const alice = 'https://social.example/users/alice';
		const note = buildNote(
			ctx,
			actor,
			{
				id: 'reply',
				proxyActorId: actor.id,
				twitterPostId: '200',
				text: 'nice <post>',
				...noContent,
				audience: 'public',
				status: 'delivered',
				publishedAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
				replyToObjectId: 'https://social.example/notes/1',
				replyToActorId: alice,
				replyToActorHandle: '@alice@social.example',
				replyToInboxUrl: `${alice}/inbox`,
				deletionSuspectedAt: null,
				deletedAt: null,
				deletionDeliveredAt: null,
				existenceCheckedAt: null,
				createdAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
				updatedAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
			},
			[],
		);

		expect(note.replyTargetId?.href).toBe('https://social.example/notes/1');
		expect(note.ccIds.map(id => id.href)).toEqual([`${origin}/actors/${actor.id}/followers`, alice]);
		expect(note.content?.toString()).toBe(
			`<p><span class="h-card"><a href="${alice}" class="u-url mention">@alice@social.example</a></span> nice &lt;post&gt;</p>`,
		);
		const tags = await Array.fromAsync(note.getTags());
		expect(tags.map(tag => (tag instanceof Mention ? tag.href?.href : undefined))).toEqual([alice]);
	});

	it('添付メディア, 引用, 編集時刻をNoteへ反映, 引用非対応実装向けのRE表記を本文末尾へ追加', async () => {
		const ctx = federation.createContext(new URL(origin));
		const actor = repositories.proxyActors.findById(actorId);
		if (actor === undefined) throw new Error('Proxy actor is missing');
		const quoteObjectId = `${origin}/actors/${actorId}/posts/50`;
		const note = buildNote(
			ctx,
			actor,
			{
				id: 'post',
				proxyActorId: actor.id,
				twitterPostId: '100',
				text: '',
				...noContent,
				latestTwitterPostId: '120',
				media: [
					{
						type: 'image',
						url: 'https://pbs.twimg.com/media/a.jpg?name=large',
						mediaType: 'image/jpeg',
						width: 10,
						height: 20,
						description: 'cat',
					},
					{
						type: 'gif',
						url: 'https://video.twimg.com/tweet_video/b.mp4',
						mediaType: 'video/mp4',
						width: null,
						height: null,
						description: null,
					},
				],
				sensitive: true,
				quoteTwitterPostId: '50',
				quoteObjectId,
				audience: 'public',
				status: 'update_pending',
				publishedAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
				editedAt: Temporal.Instant.from('2026-12-14T12:30:00Z'),
				replyToObjectId: null,
				replyToActorId: null,
				replyToActorHandle: null,
				replyToInboxUrl: null,
				deletionSuspectedAt: null,
				deletedAt: null,
				deletionDeliveredAt: null,
				existenceCheckedAt: null,
				createdAt: Temporal.Instant.from('2026-12-14T12:00:00Z'),
				updatedAt: Temporal.Instant.from('2026-12-14T12:30:00Z'),
			},
			[],
		);

		expect(await note.toJsonLd()).toMatchObject({
			content:
				'<p class="quote-inline">RE: <a href="https://x.com/i/status/50" rel="nofollow noopener noreferrer" target="_blank">https://x.com/i/status/50</a></p>',
			sensitive: true,
			quote: quoteObjectId,
			quoteUrl: quoteObjectId,
			_misskey_quote: quoteObjectId,
			url: 'https://x.com/i/status/120',
			updated: '2026-12-14T12:30:00Z',
			attachment: [
				{ type: 'Image', mediaType: 'image/jpeg', url: 'https://pbs.twimg.com/media/a.jpg?name=large', name: 'cat', width: 10, height: 20 },
				{ type: 'Video', mediaType: 'video/mp4', url: 'https://video.twimg.com/tweet_video/b.mp4' },
			],
		});
	});

	it('内部APIのパスを提供しない', async () => {
		expect((await app.request(`${origin}/api/subscriptions`)).status).toBe(404);
	});
});
