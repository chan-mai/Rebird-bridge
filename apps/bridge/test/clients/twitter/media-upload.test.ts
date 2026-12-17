import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { truncateAltText, uploadMedia } from '../../../src/clients/twitter/media-upload.ts';
import { TwitterRateLimits } from '../../../src/clients/twitter/rate-limit.ts';

import type { BrowserSession } from '../../../src/clients/twitter/browser-pool.ts';
import type { ObservedResponse } from '../../../src/clients/twitter/rate-limit.ts';
import type { PageRequest, PageResponse } from '../../../src/clients/twitter/web-app-client.ts';

const now = Temporal.Instant.from('2026-12-16T00:00:00Z');

// blockedはルートでのレート制限による中断, failedは通信失敗, bodyFailsはヘッダ受信後の本文取得失敗
type FakeResponse = (PageResponse & { headers?: Record<string, string>; bodyFails?: true }) | 'blocked' | 'failed';

// ページのrequestイベントとresponseイベントの代替
function fakeSession(respond: (request: PageRequest) => FakeResponse): {
	session: BrowserSession;
	requests: PageRequest[];
} {
	const requests: PageRequest[] = [];
	const events = new EventEmitter();
	const rateLimits = new TwitterRateLimits(() => now).forAccount('account-1');
	const rateLimitedRequests = new WeakSet<object>();
	const observedResponses = new WeakMap<object, ObservedResponse>();
	const session = {
		apiAuthorization: () => 'Bearer token',
		context: { cookies: async () => [{ name: 'ct0', value: 'csrf' }] },
		rateLimits,
		rateLimitedRequests,
		observedResponses,
		page: events,
		client: {
			fetch: async (request: PageRequest) => {
				requests.push(request);
				const response = respond(request);
				const sent = {
					url: () => request.url,
					response: async () => (typeof response === 'string' ? null : { status: () => response.status }),
				};
				if (response === 'blocked') rateLimitedRequests.add(sent);
				events.emit('request', sent);
				if (typeof response === 'string') throw new Error('net::ERR_FAILED');
				const headers = response.headers ?? {};
				observedResponses.set(sent, { status: response.status, headers, receivedAt: now });
				rateLimits.record(request.url, response.status, headers);
				if (response.bodyFails === true) throw new Error('Failed to read the response body');
				return { status: response.status, body: response.body };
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

	const media = { data: new Uint8Array([1]), mediaType: 'image/png', description: null };
	const limitedBody = '{"errors":[{"code":88,"message":"Rate limit exceeded"}]}';

	it('説明追加の429の後は説明付きのメディアをINIT前に拒否, 説明なしのメディアはアップロード', async () => {
		const { session, requests } = fakeSession(request => {
			if (commandOf(request) === 'INIT') return { status: 202, body: '{"media_id_string":"42"}' };
			if (commandOf(request) === null) return { status: 429, body: limitedBody, headers: { 'retry-after': '300' } };
			return { status: 200, body: '' };
		});
		const described = { ...media, description: 'cat' };

		await expect(uploadMedia(session, described)).rejects.toMatchObject({ kind: 'rate_limited' });
		const sent = requests.length;
		await expect(uploadMedia(session, described)).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for x.com/i/api/1.1/media/metadata/create.json is exceeded until ${now.add({ minutes: 5 }).toString()}`,
		});
		expect(requests).toHaveLength(sent);
		await expect(uploadMedia(session, media)).resolves.toBe('42');
		expect(requests.slice(sent).map(commandOf)).toEqual(['INIT', 'APPEND', 'FINALIZE']);
	});

	it('HTTP 403とコード88の応答をrate_limitedとして拒否, retry-afterまで未送信で拒否', async () => {
		const { session, requests } = fakeSession(() => ({
			status: 403,
			body: '{"errors":[{"code":88}]}',
			headers: { 'retry-after': '300' },
		}));

		await expect(uploadMedia(session, media)).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for upload.x.com/i/media/upload.json is exceeded until ${now.add({ minutes: 5 }).toString()}`,
		});
		await expect(uploadMedia(session, media)).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(requests.map(commandOf)).toEqual(['INIT']);
	});

	it('HTTP 200とコード88の応答をrate_limitedとして拒否, 既定の15分まで未送信で拒否', async () => {
		const { session, requests } = fakeSession(() => ({ status: 200, body: '{"errors":[{"code":88}]}' }));

		await expect(uploadMedia(session, media)).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for upload.x.com/i/media/upload.json is exceeded until ${now.add({ minutes: 15 }).toString()}`,
		});
		await expect(uploadMedia(session, media)).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(requests.map(commandOf)).toEqual(['INIT']);
	});

	it('429応答をrate_limitedとして拒否, retry-afterまで未送信で拒否', async () => {
		const { session, requests } = fakeSession(() => ({ status: 429, body: limitedBody, headers: { 'retry-after': '60' } }));

		await expect(uploadMedia(session, media)).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for upload.x.com/i/media/upload.json is exceeded until ${now.add({ seconds: 60 }).toString()}`,
		});
		await expect(uploadMedia(session, media)).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(requests.map(commandOf)).toEqual(['INIT']);
	});

	it('解除時刻が経過済みの429は当該要求だけrate_limited, 新たな停止を設定せず次の要求を送信', async () => {
		const past = String(now.subtract({ minutes: 1 }).epochMilliseconds / 1000);
		const { session, requests } = fakeSession(() => ({ status: 429, body: limitedBody, headers: { 'x-rate-limit-reset': past } }));

		await expect(uploadMedia(session, media)).rejects.toMatchObject({
			kind: 'rate_limited',
			message: 'Rate limit for upload.x.com/i/media/upload.json is exceeded',
		});
		await expect(uploadMedia(session, media)).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(requests.map(commandOf)).toEqual(['INIT', 'INIT']);
	});

	it('当該要求がルートで中断された時だけrate_limited, その他の通信失敗はunavailable', async () => {
		const blocked = fakeSession(() => 'blocked');
		const failed = fakeSession(() => 'failed');

		await expect(uploadMedia(blocked.session, media)).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(uploadMedia(failed.session, media)).rejects.toMatchObject({ kind: 'unavailable' });
	});

	it('HTTP 429の応答ヘッダを記録した後に本文の取得が失敗した要求をrate_limited, 200での同じ失敗はunavailable', async () => {
		const limited = fakeSession(() => ({ status: 429, body: '', headers: { 'retry-after': '60' }, bodyFails: true }));
		const succeeded = fakeSession(() => ({ status: 200, body: '', bodyFails: true }));

		await expect(uploadMedia(limited.session, media)).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for upload.x.com/i/media/upload.json is exceeded until ${now.add({ seconds: 60 }).toString()}`,
		});
		await expect(uploadMedia(succeeded.session, media)).rejects.toMatchObject({ kind: 'unavailable' });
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
