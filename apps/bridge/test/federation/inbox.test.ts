import { Document, Note } from '@fedify/vocab';
import { describe, expect, it } from 'vitest';
import { toIncomingNote } from '../../src/federation/inbox.ts';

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
