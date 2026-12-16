import { describe, expect, it } from 'vitest';
import { RateLimitTracker } from '../../../src/clients/twitter/rate-limit.ts';
import { TwitterWebClient } from '../../../src/clients/twitter/web-client.ts';

import type { BrowserSession, TwitterBrowserPool } from '../../../src/clients/twitter/browser-pool.ts';
import type { GraphqlOperationCatalog } from '../../../src/clients/twitter/operation-catalog.ts';
import type { RateLimitHeaders, RateLimitObservation } from '../../../src/clients/twitter/rate-limit.ts';
import type { GraphQLRequest } from '../../../src/clients/twitter/web-app-client.ts';

// observe: false時は応答を記録しない
type Reply = { status: number; headers?: RateLimitHeaders; raw?: unknown; error?: Error; observe?: boolean };

const ref = { accountId: 'account', twitterUserId: '100' };
const media = { data: new Uint8Array([1]), mediaType: 'image/png', description: null };

// 使用するプロパティのみの代替
function fakeClient(respond: (operationName: string) => Reply) {
	const requests: string[] = [];
	const uploads: string[] = [];
	const observations = new Map<string, RateLimitObservation>();
	let sessionRuns = 0;
	const session = {
		page: { url: () => 'https://x.com/home' },
		context: {
			cookies: async () => [
				{ name: 'auth_token', value: 'token' },
				{ name: 'twid', value: 'u%3D100' },
				{ name: 'ct0', value: 'csrf' },
			],
		},
		scriptUrls: new Set<string>(),
		apiAuthorization: () => 'Bearer token',
		rateLimitObservation: (name: string) => observations.get(name),
		client: {
			graphQLFullResponse: async (operation: GraphQLRequest) => {
				requests.push(operation.operationName);
				const reply = respond(operation.operationName);
				if (reply.observe !== false) {
					observations.set(operation.operationName, {
						status: reply.status,
						headers: reply.headers ?? {},
						observedAt: Temporal.Now.instant(),
					});
				}
				if (reply.error !== undefined) throw reply.error;
				return reply.raw;
			},
			fetch: async (request: { url: string }) => {
				uploads.push(new URL(request.url).searchParams.get('command') ?? request.url);
				return { status: 429, body: '', headers: { 'retry-after': '120' } };
			},
		},
	} as unknown as BrowserSession;
	const pool = {
		run: async <T>(_accountId: string, task: (session: BrowserSession) => Promise<T>) => {
			sessionRuns++;
			return task(session);
		},
		removeProfile: async () => undefined,
	} as unknown as TwitterBrowserPool;
	const catalog = {
		find: async (_urls: readonly string[], name: string): Promise<GraphQLRequest> => ({
			queryId: 'query',
			operationName: name,
			operationType: 'query',
			metadata: { featureSwitches: [], fieldToggles: [] },
		}),
	} as unknown as GraphqlOperationCatalog;
	const client = new TwitterWebClient({ pool, catalog, rateLimits: new RateLimitTracker() });
	return { client, requests, uploads, observations, sessionRuns: () => sessionRuns };
}

const limitedResponse = (): Reply => ({ status: 429, headers: { 'retry-after': '60' }, error: new Error('HTTP 429') });

describe('TwitterWebClient rate limits', () => {
	it('取得要求のHTTP 429をrate_limited, 解除前の同じ操作をブラウザ操作と送信なしで拒否', async () => {
		const { client, requests, sessionRuns } = fakeClient(limitedResponse);

		await expect(client.findUserByScreenName(ref, 'alice')).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.findUserByScreenName(ref, 'alice')).rejects.toMatchObject({ kind: 'rate_limited' });

		expect(requests).toEqual(['UserByScreenName']);
		expect(sessionRuns()).toBe(1);
	});

	it('別のアカウントと別の操作の要求は制限中でも送信', async () => {
		const { client, requests } = fakeClient(name => (name === 'UserByScreenName' ? limitedResponse() : { status: 200, raw: { data: {} } }));

		await expect(client.findUserByScreenName(ref, 'alice')).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.listReposters(ref, '1')).resolves.toEqual([]);
		await expect(client.findUserByScreenName({ accountId: 'other', twitterUserId: '100' }, 'alice')).rejects.toMatchObject({
			kind: 'rate_limited',
		});

		expect(requests).toEqual(['UserByScreenName', 'Retweeters', 'UserByScreenName']);
	});

	it('更新要求のHTTP 429をoutcome_unknownでなくrate_limitedとして拒否', async () => {
		const { client } = fakeClient(limitedResponse);

		await expect(client.favoritePost(ref, '1')).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.deletePost(ref, '1')).rejects.toMatchObject({ kind: 'rate_limited' });
	});

	it('429の応答を観測しない要求失敗は従来どおりunavailableとoutcome_unknown', async () => {
		const { client } = fakeClient(() => ({ status: 500, error: new Error('timeout') }));

		await expect(client.findUserByScreenName(ref, 'alice')).rejects.toMatchObject({ kind: 'unavailable' });
		await expect(client.favoritePost(ref, '1')).rejects.toMatchObject({ kind: 'outcome_unknown' });
	});

	it('HTTP 200のエラーコード88をrate_limitedとして拒否, 既定の15分間送信停止', async () => {
		const { client, requests } = fakeClient(() => ({ status: 200, raw: { errors: [{ code: 88, message: 'Rate limit exceeded' }] } }));
		const before = Temporal.Now.instant();

		const error: unknown = await client.findUserByScreenName(ref, 'alice').catch((caught: unknown) => caught);

		expect(error).toMatchObject({ kind: 'rate_limited' });
		const retryAt = (error as { retryAt: Temporal.Instant }).retryAt;
		expect(Temporal.Instant.compare(retryAt, before.add({ minutes: 15 }))).toBeGreaterThanOrEqual(0);
		await expect(client.findUserByScreenName(ref, 'alice')).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(requests).toEqual(['UserByScreenName']);
	});

	it('残数0の成功応答は結果を返却, リセット時刻まで同じ操作を送信停止', async () => {
		const reset = String(Math.floor(Temporal.Now.instant().add({ minutes: 5 }).epochMilliseconds / 1000));
		const { client, requests } = fakeClient(() => ({
			status: 200,
			headers: { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': reset },
			raw: { data: {} },
		}));

		await expect(client.findUserByScreenName(ref, 'alice')).resolves.toBeNull();
		await expect(client.findUserByScreenName(ref, 'alice')).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(requests).toEqual(['UserByScreenName']);
	});

	it('要求開始前に観測した429の応答は判定に不使用', async () => {
		const { client, observations } = fakeClient(name => ({
			status: 200,
			raw: name === 'FavoriteTweet' ? {} : { data: {} },
			observe: false,
		}));
		observations.set('UserByScreenName', { status: 429, headers: {}, observedAt: Temporal.Now.instant().subtract({ seconds: 1 }) });
		observations.set('FavoriteTweet', { status: 429, headers: {}, observedAt: Temporal.Now.instant().subtract({ seconds: 1 }) });

		await expect(client.findUserByScreenName(ref, 'alice')).resolves.toBeNull();
		await expect(client.favoritePost(ref, '1')).resolves.toBeUndefined();
	});

	it('メディアアップロードのHTTP 429で投稿を送信せず, 解除前の添付付き投稿をブラウザ操作なしで拒否', async () => {
		const { client, requests, uploads, sessionRuns } = fakeClient(() => ({ status: 200, raw: { data: {} } }));
		const post = { text: 'hello', inReplyToPostId: null, media: [media], sensitive: false, quotePostUrl: null, editOfPostId: null };

		await expect(client.createPost(ref, post)).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.createPost(ref, post)).rejects.toMatchObject({ kind: 'rate_limited' });

		expect(uploads).toEqual(['INIT']);
		expect(requests).toEqual([]);
		expect(sessionRuns()).toBe(1);
	});
});
