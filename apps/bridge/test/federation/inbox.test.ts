import { Document, Note, PUBLIC_COLLECTION } from '@fedify/vocab';
import { describe, expect, it } from 'vitest';
import { handleNoteUpdate, handleUndo, toIncomingNote } from '../../src/federation/inbox.ts';
import { FediverseToTwitterService } from '../../src/services/fediverse-to-twitter-service.ts';
import { createClock } from '../support/clock.ts';
import {
	createTestRepositories,
	remoteActor,
	seedProxyActor,
	seedTwitterAccount,
	seedUser,
	seedVerifiedFediverseAccount,
} from '../support/database.ts';
import { FakeMedia, FakeTwitter } from '../support/fakes.ts';

import type { Context, DocumentLoader } from '@fedify/fedify';

const actorId = new URL('https://social.example/users/alice');

function fakeContext(documents: Record<string, unknown>): {
	ctx: Pick<Context<void>, 'documentLoader' | 'canonicalOrigin' | 'parseUri'>;
	loaded: string[];
} {
	const loaded: string[] = [];
	const documentLoader: DocumentLoader = async url => {
		loaded.push(url);
		const document = documents[url];
		if (document === undefined) throw new Error(`Not found: ${url}`);
		return { contextUrl: null, documentUrl: url, document };
	};
	return { ctx: { documentLoader, canonicalOrigin: 'https://bridge.example', parseUri: () => null }, loaded };
}

const document = (id: string) => ({
	'@context': 'https://www.w3.org/ns/activitystreams',
	id,
	type: 'Document',
	mediaType: 'image/png',
	url: `${id}.png`,
});

const note = (attachments: (Document | URL)[]) =>
	new Note({ id: new URL('https://social.example/notes/1'), attribution: actorId, attachments });

describe('handleUndo', () => {
	it('元のAnnounceを取得できないUndoでも本人のリポストを取り消し, 別の送信者のUndoは無視', async () => {
		const repositories = createTestRepositories();
		try {
			const clock = createClock();
			const twitter = new FakeTwitter();
			const service = new FediverseToTwitterService({ ...repositories, twitter, media: new FakeMedia(), now: clock.now });
			const alice = remoteActor('alice');
			const mallory = remoteActor('mallory');
			seedUser(repositories, 'user-1');
			seedVerifiedFediverseAccount(repositories, 'user-1', alice);
			seedTwitterAccount(repositories, 'user-1', { twitterUserId: '1', screenName: 'alice' });
			seedUser(repositories, 'user-2');
			seedVerifiedFediverseAccount(repositories, 'user-2', mallory);
			seedTwitterAccount(repositories, 'user-2', { twitterUserId: '2', screenName: 'mallory' });
			const proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
			repositories.mirroredPosts.startAndAdvanceCursor(
				{ proxyActorId: proxyActor.id, twitterPostId: '1900000000000000001', text: 'x', publishedAt: clock.now(), audience: 'public' },
				[],
				clock.now(),
			);
			const announceId = 'https://social.example/users/alice/statuses/1/activity';
			await service.handleRepost({
				activityId: announceId,
				actorId: alice.id,
				objectId: `https://bridge.example/actors/${proxyActor.id}/posts/1900000000000000001`,
				target: { proxyActorId: proxyActor.id, twitterPostId: '1900000000000000001' },
				isPublic: true,
			});
			const deps = { followers: repositories.followers, fediverseToTwitter: service };
			const ctx = { parseUri: () => null };

			await handleUndo(ctx, deps, new URL(mallory.id), null, new URL(announceId));
			expect(twitter.unreposts).toEqual([]);

			await handleUndo(ctx, deps, new URL(alice.id), null, new URL(announceId));
			expect(twitter.unreposts.map(call => call.postId)).toEqual(['1900000000000000001']);
		} finally {
			repositories.close();
		}
	});

	it('元のFollowを取得できないUndoでもFollowのIDと送信者が一致するフォロワーだけを削除', async () => {
		const repositories = createTestRepositories();
		try {
			const clock = createClock();
			const service = new FediverseToTwitterService({
				...repositories,
				twitter: new FakeTwitter(),
				media: new FakeMedia(),
				now: clock.now,
			});
			const proxyActor = seedProxyActor(repositories, '1234567890', 'rebird_test');
			const followId = 'https://social.example/users/alice#follows/1';
			repositories.followers.save({
				proxyActorId: proxyActor.id,
				actorId: actorId.href,
				inboxUrl: `${actorId.href}/inbox`,
				sharedInboxUrl: null,
				followActivityId: followId,
			});
			const deps = { followers: repositories.followers, fediverseToTwitter: service };
			const ctx = { parseUri: () => null };

			await handleUndo(ctx, deps, new URL('https://social.example/users/mallory'), null, new URL(followId));
			await handleUndo(ctx, deps, actorId, null, new URL('https://social.example/users/alice#follows/2'));
			expect(repositories.followers.find(proxyActor.id, actorId.href)).toBeDefined();

			await handleUndo(ctx, deps, actorId, null, new URL(followId));
			expect(repositories.followers.find(proxyActor.id, actorId.href)).toBeUndefined();
		} finally {
			repositories.close();
		}
	});
});

describe('handleNoteUpdate', () => {
	const publicNote = (to: URL) =>
		new Note({
			id: new URL('https://social.example/notes/1'),
			attribution: actorId,
			to,
			attachments: [new URL('https://social.example/media/1')],
		});
	const fakeService = (editTarget: boolean) => {
		const handled: string[] = [];
		return {
			handled,
			fediverseToTwitter: {
				isEditTarget: () => editTarget,
				handleNoteUpdate: async (_note: unknown, activityId: string) => {
					handled.push(activityId);
					return { outcome: 'duplicate' as const };
				},
			} as unknown as Parameters<typeof handleNoteUpdate>[1]['fediverseToTwitter'],
		};
	};
	const updateId = new URL('https://social.example/notes/1#updates/1');

	it('公開範囲外か編集同期対象外のNoteは添付の外部参照を解決しない', async () => {
		const { ctx, loaded } = fakeContext({});
		const notTarget = fakeService(false);
		const target = fakeService(true);

		await handleNoteUpdate(ctx, notTarget, actorId, publicNote(PUBLIC_COLLECTION), updateId);
		await handleNoteUpdate(ctx, target, actorId, publicNote(new URL('https://social.example/users/alice/followers')), updateId);

		expect(loaded).toEqual([]);
		expect([...notTarget.handled, ...target.handled]).toEqual([]);
	});

	it('公開かつ編集同期対象のNoteは添付を解決して同期処理へ渡す', async () => {
		const { ctx, loaded } = fakeContext({ 'https://social.example/media/1': document('https://social.example/media/1') });
		const target = fakeService(true);

		await handleNoteUpdate(ctx, target, actorId, publicNote(PUBLIC_COLLECTION), updateId);

		expect(loaded).toEqual(['https://social.example/media/1']);
		expect(target.handled).toEqual([updateId.href]);
	});
});

describe('toIncomingNote', () => {
	it('埋め込みとURL参照の添付を取得', async () => {
		const { ctx, loaded } = fakeContext({ 'https://social.example/media/2': document('https://social.example/media/2') });

		const incoming = await toIncomingNote(
			ctx,
			actorId,
			note([
				new Document({ url: new URL('https://social.example/media/1.png'), mediaType: 'image/png' }),
				new URL('https://social.example/media/2'),
			]),
		);

		expect(incoming.attachments.map(attachment => attachment.url)).toEqual([
			'https://social.example/media/1.png',
			'https://social.example/media/2.png',
		]);
		expect(incoming.hasUnsupportedAttachments).toBe(false);
		expect(loaded).toEqual(['https://social.example/media/2']);
	});

	it('上限を超える添付はURL参照を取得せず同期対象外', async () => {
		const { ctx, loaded } = fakeContext({});
		const references = Array.from({ length: 5 }, (_, index) => new URL(`https://social.example/media/${index}`));

		const incoming = await toIncomingNote(ctx, actorId, note(references));

		expect(incoming).toMatchObject({ attachments: [], hasUnsupportedAttachments: true });
		expect(loaded).toEqual([]);
	});

	it('取得に失敗した添付の参照を同期対象外として扱う', async () => {
		const { ctx } = fakeContext({ 'https://social.example/media/1': document('https://social.example/media/1') });

		const incoming = await toIncomingNote(
			ctx,
			actorId,
			note([new URL('https://social.example/media/1'), new URL('https://social.example/media/missing')]),
		);

		expect(incoming.attachments).toHaveLength(1);
		expect(incoming.hasUnsupportedAttachments).toBe(true);
	});
});
