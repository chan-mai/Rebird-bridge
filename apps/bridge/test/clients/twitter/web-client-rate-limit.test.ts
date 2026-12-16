import { describe, expect, it } from 'vitest';
import { RateLimitTracker } from '../../../src/clients/twitter/rate-limit.ts';
import { TwitterWebClient } from '../../../src/clients/twitter/web-client.ts';

import type { BrowserSession, TwitterBrowserPool } from '../../../src/clients/twitter/browser-pool.ts';
import type { GraphqlOperationCatalog } from '../../../src/clients/twitter/operation-catalog.ts';
import type { RateLimitHeaders, RateLimitObservation } from '../../../src/clients/twitter/rate-limit.ts';
import type { GraphQLRequest, PageResponse } from '../../../src/clients/twitter/web-app-client.ts';

// observe: false時は今回の要求の応答を記録しない
type Reply = { status: number; headers?: RateLimitHeaders; raw?: unknown; error?: Error; observe?: boolean };
type Recorded = { operationName: string; observation: RateLimitObservation };

const ref = { accountId: 'account', twitterUserId: '100' };
const media = { data: new Uint8Array([1]), mediaType: 'image/png', description: null };
const post = { text: 'hello', inReplyToPostId: null, media: [media], sensitive: false, quotePostUrl: null, editOfPostId: null };

// 使用するプロパティのみの代替
function fakeClient(
	respond: (operationName: string, variables: Record<string, unknown>, record: (entry: Recorded) => void) => Reply,
	uploadResponse: PageResponse = { status: 429, body: '', headers: { 'retry-after': '120' } },
) {
	const requests: string[] = [];
	const uploads: string[] = [];
	const responses: Recorded[] = [];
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
		graphqlResponses: (operationName: string, sentSince: Temporal.Instant) =>
			responses
				.filter(entry => entry.operationName === operationName && Temporal.Instant.compare(entry.observation.sentAt, sentSince) >= 0)
				.map(entry => entry.observation),
		client: {
			graphQLFullResponse: async (operation: GraphQLRequest, variables: Record<string, unknown>) => {
				requests.push(operation.operationName);
				const sentAt = Temporal.Now.instant();
				const reply = respond(operation.operationName, variables, entry => responses.push(entry));
				if (reply.observe !== false) {
					responses.push({
						operationName: operation.operationName,
						observation: { status: reply.status, headers: reply.headers ?? {}, sentAt, variables },
					});
				}
				if (reply.error !== undefined) throw reply.error;
				return reply.raw;
			},
			fetch: async (request: { url: string }) => {
				uploads.push(new URL(request.url).searchParams.get('command') ?? request.url);
				return uploadResponse;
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
	return { client, requests, uploads, sessionRuns: () => sessionRuns };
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

	it('呼び出し前に送信された同じ操作の429が実行中に届いても更新失敗はoutcome_unknown, 後続の送信は継続', async () => {
		const { client, requests } = fakeClient((name, variables, record) => {
			record({
				operationName: name,
				observation: { status: 429, headers: {}, sentAt: Temporal.Now.instant().subtract({ seconds: 1 }), variables },
			});
			return { status: 0, error: new Error('timeout'), observe: false };
		});

		await expect(client.favoritePost(ref, '1')).rejects.toMatchObject({ kind: 'outcome_unknown' });
		await expect(client.favoritePost(ref, '1')).rejects.toMatchObject({ kind: 'outcome_unknown' });
		expect(requests).toEqual(['FavoriteTweet', 'FavoriteTweet']);
	});

	it('実行中に送信された変数の異なる同じ操作の429は今回の要求の応答として不使用', async () => {
		const { client } = fakeClient((name, _variables, record) => {
			record({
				operationName: name,
				observation: { status: 429, headers: {}, sentAt: Temporal.Now.instant(), variables: { tweet_id: '2' } },
			});
			return { status: 0, error: new Error('timeout'), observe: false };
		});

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

	it('メディアアップロードのHTTP 429で投稿を送信せず, 解除前の添付付き投稿をブラウザ操作なしで拒否', async () => {
		const { client, requests, uploads, sessionRuns } = fakeClient(() => ({ status: 200, raw: { data: {} } }));

		await expect(client.createPost(ref, post)).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.createPost(ref, post)).rejects.toMatchObject({ kind: 'rate_limited' });

		expect(uploads).toEqual(['INIT']);
		expect(requests).toEqual([]);
		expect(sessionRuns()).toBe(1);
	});

	it('メディアアップロードのHTTP 200とコード88で投稿を送信せず, 次の添付付き投稿でアップロード要求なし', async () => {
		const { client, requests, uploads } = fakeClient(() => ({ status: 200, raw: { data: {} } }), {
			status: 200,
			body: '{"errors":[{"code":88,"message":"Rate limit exceeded"}]}',
		});

		await expect(client.createPost(ref, post)).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(client.createPost(ref, post)).rejects.toMatchObject({ kind: 'rate_limited' });

		expect(uploads).toEqual(['INIT']);
		expect(requests).toEqual([]);
	});
});
