import * as v from 'valibot';
import { describe, openWebApp, watchRequest, withTimeout } from './browser-pool.ts';
import { TwitterClientError } from './errors.ts';
import { hasRateLimitedError, rateLimitEndpoint, rateLimitedError } from './rate-limit.ts';
import { graphqlErrorsSchema } from './responses.ts';

import type { MediaUpload } from '../../services/twitter-gateway.ts';
import type { BrowserSession } from './browser-pool.ts';
import type { PageRequest, PageResponse } from './web-app-client.ts';

const uploadUrl = 'https://upload.x.com/i/media/upload.json';
const metadataUrl = 'https://x.com/i/api/1.1/media/metadata/create.json';
const chunkSize = 4 * 1024 * 1024;
const requestTimeout = Temporal.Duration.from({ seconds: 60 });
const processingTimeout = Temporal.Duration.from({ minutes: 5 });
const maxCheckInterval = Temporal.Duration.from({ seconds: 10 });
const sessionErrorCodes = new Set([32, 89, 215]);
// Xの画像の説明の上限
const maxAltTextLength = 1000;

const initResponseSchema = v.looseObject({ media_id_string: v.string() });

const processingSchema = v.looseObject({
	processing_info: v.optional(
		v.looseObject({
			state: v.string(),
			check_after_secs: v.optional(v.number()),
			error: v.optional(v.looseObject({ message: v.optional(v.string()) })),
		}),
	),
});

// メディアのアップロードに必要なAPI, 説明ありは説明追加API含む
export function mediaUploadEndpoints(media: readonly MediaUpload[]): string[] {
	if (media.length === 0) return [];
	const urls = media.some(item => item.description !== null) ? [uploadUrl, metadataUrl] : [uploadUrl];
	return urls.map(url => rateLimitEndpoint(url) ?? url);
}

// アップロード開始前の確認
export function assertMediaUploadAvailable(session: Pick<BrowserSession, 'rateLimits'>, media: readonly MediaUpload[]): void {
	for (const endpoint of mediaUploadEndpoints(media)) {
		const limitedUntil = session.rateLimits.limitedUntil(endpoint);
		if (limitedUntil !== undefined) throw rateLimitedError(endpoint, limitedUntil);
	}
}

// INIT, APPEND, FINALIZE後に処理完了まで待機, 戻り値はmedia_id
export async function uploadMedia(session: BrowserSession, media: MediaUpload): Promise<string> {
	assertMediaUploadAvailable(session, [media]);
	const headers = await apiHeaders(session);
	const init = parseJson(
		initResponseSchema,
		await send(session, {
			url: withQuery(uploadUrl, {
				command: 'INIT',
				total_bytes: String(media.data.byteLength),
				media_type: media.mediaType,
				media_category: mediaCategory(media.mediaType),
			}),
			method: 'POST',
			headers,
			body: null,
		}),
	);
	const mediaId = init.media_id_string;
	for (let offset = 0, index = 0; offset < media.data.byteLength; offset += chunkSize, index++) {
		const chunk = media.data.subarray(offset, offset + chunkSize);
		await send(session, {
			url: withQuery(uploadUrl, { command: 'APPEND', media_id: mediaId, segment_index: String(index) }),
			method: 'POST',
			headers,
			body: { type: 'binary', field: 'media', base64: Buffer.from(chunk).toString('base64') },
		});
	}
	let state = parseJson(
		processingSchema,
		await send(session, { url: withQuery(uploadUrl, { command: 'FINALIZE', media_id: mediaId }), method: 'POST', headers, body: null }),
	);
	const deadline = Temporal.Now.instant().add(processingTimeout);
	while (state.processing_info !== undefined && state.processing_info.state !== 'succeeded') {
		const info = state.processing_info;
		if (info.state === 'failed') {
			throw new TwitterClientError('rejected', `Twitter could not process the media: ${info.error?.message ?? 'unknown error'}`);
		}
		if (Temporal.Instant.compare(Temporal.Now.instant(), deadline) >= 0) {
			throw new TwitterClientError('unavailable', 'Twitter did not finish processing the media in time');
		}
		const wait = Math.min(Math.max(info.check_after_secs ?? 1, 1) * 1000, maxCheckInterval.total('milliseconds'));
		await new Promise(resolve => setTimeout(resolve, wait));
		state = parseJson(
			processingSchema,
			await send(session, { url: withQuery(uploadUrl, { command: 'STATUS', media_id: mediaId }), method: 'GET', headers, body: null }),
		);
	}
	if (media.description !== null) {
		await send(session, {
			url: metadataUrl,
			method: 'POST',
			headers,
			body: { type: 'json', value: { media_id: mediaId, alt_text: { text: truncateAltText(media.description) } } },
		});
	}
	return mediaId;
}

// 書記素単位で切り詰め, UTF-16のコードユニット数で上限判定
export function truncateAltText(text: string): string {
	if (text.length <= maxAltTextLength) return text;
	let truncated = '';
	for (const { segment } of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)) {
		if (truncated.length + segment.length > maxAltTextLength) break;
		truncated += segment;
	}
	return truncated;
}

function mediaCategory(mediaType: string): string {
	if (mediaType === 'image/gif') return 'tweet_gif';
	return mediaType.startsWith('video/') ? 'tweet_video' : 'tweet_image';
}

// WebアプリのAPI要求と同じ認証ヘッダ
async function apiHeaders(session: BrowserSession): Promise<Record<string, string>> {
	if (session.apiAuthorization() === undefined) await openWebApp(session);
	const authorization = session.apiAuthorization();
	if (authorization === undefined) throw new TwitterClientError('api_changed', 'X web app did not send an authorized API request');
	const csrfToken = (await session.context.cookies('https://x.com')).find(cookie => cookie.name === 'ct0')?.value;
	if (csrfToken === undefined || csrfToken === '') throw new TwitterClientError('session_expired', 'Twitter session has no CSRF token');
	return {
		authorization,
		'x-csrf-token': csrfToken,
		'x-twitter-auth-type': 'OAuth2Session',
		'x-twitter-active-user': 'yes',
	};
}

// 投稿前の要求, 失敗時は未投稿確定
async function send(session: BrowserSession, request: PageRequest): Promise<PageResponse> {
	const endpoint = rateLimitEndpoint(request.url) ?? request.url;
	const limitedUntil = session.rateLimits.limitedUntil(endpoint);
	if (limitedUntil !== undefined) throw rateLimitedError(endpoint, limitedUntil);
	const watcher = watchRequest(session, observed => observed.url() === request.url);
	let response: PageResponse;
	try {
		try {
			response = await withTimeout(session.client.fetch(request), requestTimeout);
		} catch (error) {
			const outcome = await watcher.outcome();
			if (outcome?.blocked === true) {
				throw rateLimitedError(endpoint, session.rateLimits.limitedUntil(endpoint), { cause: error });
			}
			// ヘッダ受信後の本文取得失敗含む
			if (outcome?.response?.status === 429) {
				throw rateLimitedError(endpoint, session.rateLimits.reject(endpoint, outcome.response), { cause: error });
			}
			throw new TwitterClientError('unavailable', `Media upload request failed: ${describe(error)}`, { cause: error });
		}
		// HTTPステータスに関わらずコード88含む, 投稿前のため未投稿確定
		if (response.status === 429 || hasRateLimitedError(parseBody(response.body))) {
			const outcome = await watcher.outcome();
			throw rateLimitedError(endpoint, session.rateLimits.reject(endpoint, outcome?.blocked === false ? outcome.response : undefined));
		}
	} finally {
		watcher.stop();
	}
	if (response.status >= 200 && response.status < 300) return response;
	const errors = readErrors(response.body);
	if (response.status === 401 || errors.some(error => error.code !== undefined && sessionErrorCodes.has(error.code))) {
		throw new TwitterClientError('session_expired', `Media upload was not authorized (HTTP ${response.status})`);
	}
	const detail = errors.map(error => error.message).join('; ');
	throw new TwitterClientError('rejected', `Media upload failed with HTTP ${response.status}${detail === '' ? '' : `: ${detail}`}`);
}

function parseBody(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

function readErrors(body: string): { message: string; code?: number | undefined }[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return [];
	}
	if (typeof parsed !== 'object' || parsed === null || !('errors' in parsed)) return [];
	const errors = v.safeParse(graphqlErrorsSchema, parsed.errors);
	return errors.success ? errors.output : [];
}

function parseJson<TSchema extends v.GenericSchema>(schema: TSchema, response: PageResponse): v.InferOutput<TSchema> {
	let body: unknown;
	try {
		body = response.body === '' ? {} : JSON.parse(response.body);
	} catch (error) {
		throw new TwitterClientError('api_changed', 'Media upload returned an invalid response', { cause: error });
	}
	const result = v.safeParse(schema, body);
	if (!result.success) throw new TwitterClientError('api_changed', `Unexpected media upload response: ${v.summarize(result.issues)}`);
	return result.output;
}

function withQuery(base: string, query: Record<string, string>): string {
	const url = new URL(base);
	for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
	return url.href;
}
