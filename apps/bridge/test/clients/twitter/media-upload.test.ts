import { describe, expect, it } from 'vitest';
import { truncateAltText, uploadMedia } from '../../../src/clients/twitter/media-upload.ts';

import type { BrowserSession } from '../../../src/clients/twitter/browser-pool.ts';
import type { PageRequest, PageResponse } from '../../../src/clients/twitter/web-app-client.ts';

function fakeSession(respond: (request: PageRequest) => PageResponse): { session: BrowserSession; requests: PageRequest[] } {
	const requests: PageRequest[] = [];
	const session = {
		apiAuthorization: () => 'Bearer token',
		context: { cookies: async () => [{ name: 'ct0', value: 'csrf' }] },
		client: {
			fetch: async (request: PageRequest) => {
				requests.push(request);
				return respond(request);
			},
		},
	};
	// 使用するプロパティのみの代替
	return { session: session as unknown as BrowserSession, requests };
}

const commandOf = (request: PageRequest) => new URL(request.url).searchParams.get('command');

describe('uploadMedia', () => {
	it('INIT, APPEND, FINALIZE, 代替テキストの登録を順に送信, media_idを返却', async () => {
		const { session, requests } = fakeSession(request =>
			commandOf(request) === 'INIT' ? { status: 202, body: '{"media_id_string":"42"}' } : { status: 200, body: '' },
		);

		await expect(uploadMedia(session, { data: new Uint8Array([1, 2, 3]), mediaType: 'image/png', description: 'cat' })).resolves.toBe('42');

		expect(requests.map(request => commandOf(request) ?? request.url)).toEqual([
			'INIT',
			'APPEND',
			'FINALIZE',
			'https://x.com/i/api/1.1/media/metadata/create.json',
		]);
		expect(new URL(requests[0]?.url ?? '').searchParams.get('media_category')).toBe('tweet_image');
		expect(requests[0]?.headers).toMatchObject({ authorization: 'Bearer token', 'x-csrf-token': 'csrf' });
		expect(requests[1]?.body).toEqual({ type: 'binary', field: 'media', base64: 'AQID' });
		expect(requests[3]?.body).toEqual({ type: 'json', value: { media_id: '42', alt_text: { text: 'cat' } } });
	});

	it('動画は処理完了までSTATUSを確認, 処理失敗をrejectedとして拒否', async () => {
		const { session, requests } = fakeSession(request => {
			if (commandOf(request) === 'INIT') return { status: 202, body: '{"media_id_string":"7"}' };
			if (commandOf(request) === 'FINALIZE') return { status: 200, body: '{"processing_info":{"state":"pending","check_after_secs":0}}' };
			if (commandOf(request) === 'STATUS')
				return { status: 200, body: '{"processing_info":{"state":"failed","error":{"message":"too long"}}}' };
			return { status: 204, body: '' };
		});

		await expect(uploadMedia(session, { data: new Uint8Array([1]), mediaType: 'video/mp4', description: null })).rejects.toMatchObject({
			kind: 'rejected',
			message: 'Twitter could not process the media: too long',
		});
		expect(new URL(requests[0]?.url ?? '').searchParams.get('media_category')).toBe('tweet_video');
		expect(requests.map(commandOf)).toEqual(['INIT', 'APPEND', 'FINALIZE', 'STATUS']);
	});

	it('認証エラーをsession_expired, その他のエラー応答をrejectedとして拒否', async () => {
		const unauthorized = fakeSession(() => ({ status: 401, body: '{"errors":[{"code":32,"message":"Could not authenticate you."}]}' }));
		const invalid = fakeSession(() => ({ status: 400, body: '{"errors":[{"code":324,"message":"Invalid media"}]}' }));
		const media = { data: new Uint8Array([1]), mediaType: 'image/gif', description: null };

		await expect(uploadMedia(unauthorized.session, media)).rejects.toMatchObject({ kind: 'session_expired' });
		await expect(uploadMedia(invalid.session, media)).rejects.toMatchObject({
			kind: 'rejected',
			message: 'Media upload failed with HTTP 400: Invalid media',
		});
	});

	it('HTTP 429をretry-afterの解除時刻付きのrate_limitedとして拒否, 以降の要求なし', async () => {
		const { session, requests } = fakeSession(() => ({ status: 429, body: 'Rate limit exceeded', headers: { 'retry-after': '60' } }));
		const before = Temporal.Now.instant();

		const error: unknown = await uploadMedia(session, { data: new Uint8Array([1]), mediaType: 'image/png', description: null }).catch(
			(caught: unknown) => caught,
		);

		expect(error).toMatchObject({ kind: 'rate_limited' });
		const retryAt = (error as { retryAt: Temporal.Instant }).retryAt;
		expect(Temporal.Instant.compare(retryAt, before.add({ seconds: 60 }))).toBeGreaterThanOrEqual(0);
		expect(Temporal.Instant.compare(retryAt, Temporal.Now.instant().add({ seconds: 60 }))).toBeLessThanOrEqual(0);
		expect(requests.map(commandOf)).toEqual(['INIT']);
	});

	it('HTTP 200のエラーコード88をrate_limitedとして拒否', async () => {
		const { session, requests } = fakeSession(() => ({ status: 200, body: '{"errors":[{"code":88,"message":"Rate limit exceeded"}]}' }));

		await expect(uploadMedia(session, { data: new Uint8Array([1]), mediaType: 'image/png', description: null })).rejects.toMatchObject({
			kind: 'rate_limited',
		});
		expect(requests.map(commandOf)).toEqual(['INIT']);
	});

	it('1,000文字を超える代替テキストを切り詰めて登録', async () => {
		const { session, requests } = fakeSession(request =>
			commandOf(request) === 'INIT' ? { status: 202, body: '{"media_id_string":"42"}' } : { status: 200, body: '' },
		);

		await uploadMedia(session, { data: new Uint8Array([1]), mediaType: 'image/png', description: 'a'.repeat(1200) });

		const metadata = requests.at(-1)?.body;
		expect(metadata).toMatchObject({ type: 'json', value: { media_id: '42', alt_text: { text: 'a'.repeat(1000) } } });
	});
});

describe('truncateAltText', () => {
	it('上限以下はそのまま, 超過時は絵文字を途中で分割せず上限内で切り詰め', () => {
		const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';

		expect(truncateAltText('a'.repeat(1000))).toBe('a'.repeat(1000));
		expect(truncateAltText(`${'a'.repeat(995)}${family}`)).toBe('a'.repeat(995));
		// familyはUTF-16で8コードユニット
		expect(truncateAltText(`${'a'.repeat(990)}${family}${'b'.repeat(10)}`)).toBe(`${'a'.repeat(990)}${family}bb`);
	});
});
