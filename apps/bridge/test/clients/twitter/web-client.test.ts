import { EventEmitter } from 'node:events';
import * as v from 'valibot';
import { describe, expect, it, vi } from 'vitest';
import { TwitterBrowserPool } from '../../../src/clients/twitter/browser-pool.ts';
import { TwitterRateLimits } from '../../../src/clients/twitter/rate-limit.ts';
import { collectRetweetersPage, retweetersSchema } from '../../../src/clients/twitter/responses.ts';
import {
	collectAllPages,
	isGraphqlRequestFor,
	sendGraphql,
	toBrowserCookies,
	TwitterWebClient,
	verifyRetweetMutation,
} from '../../../src/clients/twitter/web-client.ts';

import type { BrowserSession } from '../../../src/clients/twitter/browser-pool.ts';
import type { GraphqlOperationCatalog } from '../../../src/clients/twitter/operation-catalog.ts';
import type { AccountRateLimits, ObservedResponse } from '../../../src/clients/twitter/rate-limit.ts';
import type { GraphQLRequest } from '../../../src/clients/twitter/web-app-client.ts';

describe('toBrowserCookies', () => {
	it('x.com向けに有効期限1年のブラウザCookieを生成', () => {
		const now = Temporal.Now.instant().epochMilliseconds / 1000;
		const cookies = toBrowserCookies({ authToken: 'token', ct0: 'csrf', twid: 'u%3D1' });

		expect(cookies.map(cookie => [cookie.name, cookie.value, cookie.httpOnly, cookie.sameSite])).toEqual([
			['auth_token', 'token', true, 'None'],
			['ct0', 'csrf', false, 'Lax'],
			['twid', 'u%3D1', false, 'None'],
		]);
		for (const cookie of cookies) {
			expect(cookie.domain).toBe('.x.com');
			expect(cookie.expires).toBeGreaterThan(now + 364 * 86_400);
		}
	});
});

describe('collectAllPages', () => {
	const retweetersPage = (users: { id: string; screenName: string }[], bottomCursor: string | undefined) =>
		collectRetweetersPage(
			v.parse(retweetersSchema, {
				data: {
					retweeters_timeline: {
						timeline: {
							instructions: [
								{
									type: 'TimelineAddEntries',
									entries: [
										...users.map(user => ({
											entryId: `user-${user.id}`,
											content: {
												itemContent: {
													itemType: 'TimelineUser',
													user_results: { result: { __typename: 'User', rest_id: user.id, core: { screen_name: user.screenName } } },
												},
											},
										})),
										...(bottomCursor === undefined
											? []
											: [{ entryId: `cursor-bottom-${bottomCursor}`, content: { cursorType: 'Bottom', value: bottomCursor } }]),
									],
								},
							],
						},
					},
				},
			}),
		);

	it('次ページカーソルをたどり2ページ目にだけいるリポストした利用者も収集', async () => {
		const cursors: (string | undefined)[] = [];
		const pages = new Map([
			['first', retweetersPage([{ id: '1', screenName: 'one' }], 'c1')],
			['c1', retweetersPage([{ id: '2', screenName: 'two' }], 'c2')],
			['c2', retweetersPage([], 'c3')],
		]);

		const users = await collectAllPages(async cursor => {
			cursors.push(cursor);
			return pages.get(cursor ?? 'first') ?? retweetersPage([], undefined);
		});

		expect(users.map(user => user.screenName)).toEqual(['one', 'two']);
		expect(cursors).toEqual([undefined, 'c1', 'c2']);
	});
});

describe('verifyRetweetMutation', () => {
	const result = { result: { __typename: 'Tweet', rest_id: '1' } };

	it('操作ごとの結果を含む応答を成功として扱う', () => {
		expect(() => verifyRetweetMutation('CreateRetweet', { data: { create_retweet: { retweet_results: result } } })).not.toThrow();
		expect(() => verifyRetweetMutation('DeleteRetweet', { data: { unretweet: { source_tweet_results: result } } })).not.toThrow();
	});

	it('既知の冪等エラーを成功, その他のエラーをrejectedとして扱う', () => {
		const error = (code: number) => ({ errors: [{ code, message: 'error' }], data: {} });

		expect(() => verifyRetweetMutation('CreateRetweet', error(327))).not.toThrow();
		expect(() => verifyRetweetMutation('DeleteRetweet', error(144))).not.toThrow();
		expect(() => verifyRetweetMutation('CreateRetweet', error(144))).toThrow(expect.objectContaining({ kind: 'rejected' }));
	});

	it('結果もエラーもない応答と別の操作の結果をoutcome_unknownとして扱う', () => {
		expect(() => verifyRetweetMutation('CreateRetweet', { data: {} })).toThrow(expect.objectContaining({ kind: 'outcome_unknown' }));
		expect(() => verifyRetweetMutation('DeleteRetweet', { data: { create_retweet: { retweet_results: result } } })).toThrow(
			expect.objectContaining({ kind: 'outcome_unknown' }),
		);
	});
});

describe('sendGraphql', () => {
	const now = Temporal.Instant.from('2026-12-16T00:00:00Z');
	const operation = (operationName: string): GraphQLRequest => ({
		queryId: 'abc123',
		operationName,
		operationType: 'query',
		metadata: { featureSwitches: [], fieldToggles: [] },
	});
	const graphqlUrl = (name: string) => `https://x.com/i/api/graphql/abc123/${name}`;

	type Page = {
		// ページ内の要求の発生, 応答をレート制限へ記録, rejectedByCodeは本文のコード88でdataなし
		send: (
			name: string,
			variables: Record<string, unknown>,
			status: number,
			headers?: Record<string, string>,
			rejectedByCode?: boolean,
		) => void;
		// ルートでのレート制限による中断, 応答なし
		block: (name: string, variables: Record<string, unknown>) => void;
	};

	// ページのrequestイベントとresponseイベントの代替
	function fakeSession(respond: (page: Page, operation: GraphQLRequest, variables: Record<string, unknown>) => unknown): {
		session: BrowserSession;
		calls: string[];
	} {
		const calls: string[] = [];
		const events = new EventEmitter();
		const rateLimits: AccountRateLimits = new TwitterRateLimits(() => now).forAccount('account-1');
		const rateLimitedRequests = new WeakSet<object>();
		const observedResponses = new WeakMap<object, ObservedResponse>();
		const request = (name: string, variables: Record<string, unknown>, status: number | null) => ({
			url: () => graphqlUrl(name),
			postData: () => JSON.stringify({ variables, queryId: 'abc123' }),
			response: async () => (status === null ? null : { status: () => status }),
		});
		const page: Page = {
			send: (name, variables, status, headers = {}, rejectedByCode) => {
				const sent = request(name, variables, status);
				events.emit('request', sent);
				const observed: ObservedResponse = { status, headers, receivedAt: now };
				if (rejectedByCode !== undefined) observed.rejectedByCode = Promise.resolve(rejectedByCode);
				observedResponses.set(sent, observed);
				rateLimits.record(graphqlUrl(name), status, headers);
			},
			block: (name, variables) => {
				const blocked = request(name, variables, null);
				rateLimitedRequests.add(blocked);
				events.emit('request', blocked);
			},
		};
		const session = {
			rateLimits,
			rateLimitedRequests,
			observedResponses,
			page: events,
			client: {
				graphQLFullResponse: async (request: GraphQLRequest, variables: Record<string, unknown>) => {
					calls.push(request.operationName);
					return respond(page, request, variables);
				},
			},
		};
		// 使用するプロパティのみの代替
		return { session: session as unknown as BrowserSession, calls };
	}

	it('当該要求が429で失敗した変更操作をrate_limited, 再開時刻まで同じ操作を未送信で拒否', async () => {
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 429, { 'retry-after': '120' });
			throw new Error('HTTP 429');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/CreateTweet is exceeded until ${now.add({ seconds: 120 }).toString()}`,
		});
		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'rate_limited',
		});
		expect(calls).toEqual(['CreateTweet']);
	});

	it('事前確認後に記録された制限でルートが当該要求を中断した変更操作をrate_limited', async () => {
		const { session } = fakeSession((page, request, variables) => {
			page.send('CreateTweet', { tweet_text: 'other' }, 429, { 'retry-after': '300' });
			page.block(request.operationName, variables);
			throw new Error('net::ERR_BLOCKED_BY_CLIENT');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/CreateTweet is exceeded until ${now.add({ minutes: 5 }).toString()}`,
		});
	});

	it('別の要求だけがルートで中断され当該要求がタイムアウトした変更操作をoutcome_unknownのまま維持', async () => {
		const { session } = fakeSession((page, request, variables) => {
			page.block(request.operationName, { tweet_text: 'other' });
			page.send(request.operationName, variables, 200);
			throw new Error('Timed out after PT30S');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'outcome_unknown',
		});
	});

	it('同じ操作名の別の要求の429と当該要求のタイムアウトが重なった変更操作をoutcome_unknownのまま維持', async () => {
		const { session } = fakeSession((page, request, variables) => {
			page.send(request.operationName, { tweet_text: 'other' }, 429);
			page.send(request.operationName, variables, 200);
			throw new Error('Timed out after PT30S');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'outcome_unknown',
		});
	});

	it('当該要求の429以外の非成功応答がデータなしのコード88で例外となった変更操作をrate_limited', async () => {
		const { session } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 403, { 'retry-after': '120' }, true);
			throw new Error('HTTP 403');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/CreateTweet is exceeded until ${now.add({ seconds: 120 }).toString()}`,
		});
	});

	it('当該要求の非成功応答にコード88がないかデータ付きの変更操作と, 重なった要求のコード88はoutcome_unknownのまま維持', async () => {
		const plain = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 403, {}, false);
			throw new Error('HTTP 403');
		});
		const overlapped = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 403, {}, true);
			page.send(request.operationName, variables, 200);
			throw new Error('Timed out after PT30S');
		});

		for (const { session } of [plain, overlapped]) {
			await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
				kind: 'outcome_unknown',
			});
		}
	});

	it('同じ操作と変数の要求が重なった変更操作は429を帰属させずoutcome_unknown, 観測した429で次の要求を停止', async () => {
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 429, { 'retry-after': '300' });
			page.send(request.operationName, variables, 200);
			throw new Error('Timed out after PT30S');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'outcome_unknown',
		});
		await expect(sendGraphql(session, operation('CreateTweet'), { tweet_text: 'a' }, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/CreateTweet is exceeded until ${now.add({ minutes: 5 }).toString()}`,
		});
		expect(calls).toEqual(['CreateTweet']);
	});

	it('データ付きのコード88はデータを返却, 当該応答のretry-afterまで同じ操作を未送信で拒否', async () => {
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 200, { 'retry-after': '90' });
			return { data: { ok: true }, errors: [{ code: 88, message: 'Rate limit exceeded' }] };
		});

		await expect(sendGraphql(session, operation('TweetDetail'), {}, 'unavailable')).resolves.toMatchObject({ data: { ok: true } });
		await expect(sendGraphql(session, operation('TweetDetail'), {}, 'unavailable')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/TweetDetail is exceeded until ${now.add({ seconds: 90 }).toString()}`,
		});
		expect(calls).toEqual(['TweetDetail']);
	});

	it('messageのないコード88だけを含むHTTP 200の応答をrate_limited', async () => {
		const { session } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 200);
			return { errors: [{ code: 88 }] };
		});

		await expect(sendGraphql(session, operation('Retweeters'), {}, 'unavailable')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/Retweeters is exceeded until ${now.add({ minutes: 15 }).toString()}`,
		});
	});

	it('HTTP 200で制限ヘッダのないコード88をrate_limited, 直後の同じ操作を未送信で拒否, 別の操作は送信', async () => {
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 200);
			if (request.operationName === 'Favoriters') return { errors: [{ code: 88, message: 'Rate limit exceeded' }] };
			return { data: { ok: true } };
		});

		await expect(sendGraphql(session, operation('Favoriters'), {}, 'unavailable')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/Favoriters is exceeded until ${now.add({ minutes: 15 }).toString()}`,
		});
		await expect(sendGraphql(session, operation('Favoriters'), {}, 'unavailable')).rejects.toMatchObject({ kind: 'rate_limited' });
		await expect(sendGraphql(session, operation('Retweeters'), {}, 'unavailable')).resolves.toEqual({ data: { ok: true } });
		expect(calls).toEqual(['Favoriters', 'Retweeters']);
	});

	it('HTTP 200でRetry-After付きのコード88をrate_limited, 再開時刻はRetry-Afterの時刻', async () => {
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 200, { 'retry-after': '120' });
			return { errors: [{ code: 88, message: 'Rate limit exceeded' }] };
		});

		await expect(sendGraphql(session, operation('Favoriters'), {}, 'unavailable')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/Favoriters is exceeded until ${now.add({ seconds: 120 }).toString()}`,
		});
		expect(session.rateLimits.limitedUntil('graphql/Favoriters')).toEqual(now.add({ seconds: 120 }));
		expect(calls).toEqual(['Favoriters']);
	});

	it('解除時刻が経過済みの429は当該操作だけrate_limited, 次の要求は送信', async () => {
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 429, { 'retry-after': '0' });
			throw new Error('HTTP 429');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), {}, 'outcome_unknown')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: 'Rate limit for graphql/CreateTweet is exceeded',
		});
		await expect(sendGraphql(session, operation('CreateTweet'), {}, 'outcome_unknown')).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(calls).toEqual(['CreateTweet', 'CreateTweet']);
	});

	it('残数0の成功応答は結果を返却, 次の要求をresetまで未送信で拒否', async () => {
		const reset = now.add({ minutes: 7 });
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 200, {
				'x-rate-limit-remaining': '0',
				'x-rate-limit-reset': String(reset.epochMilliseconds / 1000),
			});
			return { data: { ok: true } };
		});

		await expect(sendGraphql(session, operation('UserTweets'), {}, 'unavailable')).resolves.toEqual({ data: { ok: true } });
		await expect(sendGraphql(session, operation('UserTweets'), {}, 'unavailable')).rejects.toMatchObject({ kind: 'rate_limited' });
		expect(calls).toEqual(['UserTweets']);
	});

	it('resetのない残数0の成功応答は結果を返却, 次の要求を既定の15分後まで未送信で拒否', async () => {
		const { session, calls } = fakeSession((page, request, variables) => {
			page.send(request.operationName, variables, 200, { 'x-rate-limit-remaining': '0' });
			return { data: { ok: true } };
		});

		await expect(sendGraphql(session, operation('UserTweets'), {}, 'unavailable')).resolves.toEqual({ data: { ok: true } });
		await expect(sendGraphql(session, operation('UserTweets'), {}, 'unavailable')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/UserTweets is exceeded until ${now.add({ minutes: 15 }).toString()}`,
		});
		expect(calls).toEqual(['UserTweets']);
	});

	it('429以外の送信失敗を指定の種類で拒否', async () => {
		const { session } = fakeSession(() => {
			throw new Error('socket closed');
		});

		await expect(sendGraphql(session, operation('CreateTweet'), {}, 'outcome_unknown')).rejects.toMatchObject({ kind: 'outcome_unknown' });
		await expect(sendGraphql(session, operation('UserTweets'), {}, 'unavailable')).rejects.toMatchObject({ kind: 'unavailable' });
	});
});

describe('isGraphqlRequestFor', () => {
	const operation: GraphQLRequest = {
		queryId: 'abc123',
		operationName: 'Favoriters',
		operationType: 'query',
		metadata: { featureSwitches: [], fieldToggles: [] },
	};
	const expected = JSON.stringify({ count: 100, tweetId: '1' });

	it('GETのクエリとPOSTの本文のvariablesをキー順に関係なく照合', () => {
		const query = encodeURIComponent(JSON.stringify({ tweetId: '1', count: 100 }));
		expect(isGraphqlRequestFor(`https://x.com/i/api/graphql/abc123/Favoriters?variables=${query}`, null, operation, expected)).toBe(true);
		expect(
			isGraphqlRequestFor(
				'https://x.com/i/api/graphql/abc123/Favoriters',
				JSON.stringify({ variables: { tweetId: '1', count: 100 } }),
				operation,
				expected,
			),
		).toBe(true);
	});

	it('別のqueryId, 別の操作, 別の変数, 解釈できない本文を不一致と判定', () => {
		const body = JSON.stringify({ variables: { tweetId: '1', count: 100 } });
		expect(isGraphqlRequestFor('https://x.com/i/api/graphql/zzz/Favoriters', body, operation, expected)).toBe(false);
		expect(isGraphqlRequestFor('https://x.com/i/api/graphql/abc123/Retweeters', body, operation, expected)).toBe(false);
		expect(
			isGraphqlRequestFor(
				'https://x.com/i/api/graphql/abc123/Favoriters',
				JSON.stringify({ variables: { tweetId: '2', count: 100 } }),
				operation,
				expected,
			),
		).toBe(false);
		expect(isGraphqlRequestFor('https://x.com/i/api/graphql/abc123/Favoriters', '{', operation, expected)).toBe(false);
	});
});

describe('TwitterWebClientのブラウザ起動前の制限確認', () => {
	it('制限記録後にブラウザが終了していても同じ操作はブラウザを起動せずrate_limited, 別の操作は起動処理へ進む', async () => {
		const accountId = '00000000-0000-4000-8000-000000000001';
		const now = Temporal.Now.instant();
		const limits = new TwitterRateLimits(() => now);
		limits.forAccount(accountId).record('https://x.com/i/api/graphql/abc123/TweetDetail', 429, { 'retry-after': '600' });
		const pool = new TwitterBrowserPool({
			profilesDir: '/nonexistent',
			headless: true,
			idleTimeout: Temporal.Duration.from({ seconds: 1 }),
			rateLimits: limits,
		});
		await pool.closeAll();
		const run = vi.spyOn(pool, 'run');
		const client = new TwitterWebClient({ pool, catalog: {} as unknown as GraphqlOperationCatalog });
		const ref = { accountId, twitterUserId: '42' };

		await expect(client.listReplies(ref, '1')).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for graphql/TweetDetail is exceeded until ${now.add({ minutes: 10 }).toString()}`,
		});
		expect(run).not.toHaveBeenCalled();

		await expect(client.listLikers(ref, '1')).rejects.toMatchObject({ kind: 'unavailable', message: 'Browser pool is shut down' });
		expect(run).toHaveBeenCalledTimes(1);
	});
});

describe('TwitterWebClient.createPost', () => {
	const cases = [
		{
			name: '投稿APIだけが制限中の時メディアをアップロードせずrate_limitedで拒否',
			limitedUrl: 'https://x.com/i/api/graphql/abc123/CreateTweet',
			endpoint: 'graphql/CreateTweet',
		},
		{
			name: '説明追加APIだけが制限中の時説明付きのメディアを含む投稿は最初のメディアもアップロードせずrate_limitedで拒否',
			limitedUrl: 'https://x.com/i/api/1.1/media/metadata/create.json',
			endpoint: 'x.com/i/api/1.1/media/metadata/create.json',
		},
	] as const;

	it.each(cases)('$name', async ({ limitedUrl, endpoint }) => {
		const now = Temporal.Now.instant();
		const rateLimits = new TwitterRateLimits(() => now).forAccount('account-1');
		rateLimits.record(limitedUrl, 429, { 'retry-after': '600' });
		const fetched: unknown[] = [];
		const lookups: string[] = [];
		const session = {
			rateLimits,
			page: { url: () => 'https://x.com/home' },
			context: {
				cookies: async () => [
					{ name: 'auth_token', value: 'token' },
					{ name: 'twid', value: 'u%3D42' },
				],
			},
			client: {
				fetch: async (request: unknown) => {
					fetched.push(request);
					return { status: 200, body: '' };
				},
			},
		};
		// 使用するメソッドのみの代替
		const pool = {
			run: async (_accountId: string, task: (session: unknown) => Promise<unknown>) => task(session),
			rateLimitedUntil: (_accountId: string, endpoint: string) => rateLimits.limitedUntil(endpoint),
		};
		const catalog = {
			find: async (_urls: readonly string[], name: string) => {
				lookups.push(name);
				return undefined;
			},
		};
		const client = new TwitterWebClient({
			pool: pool as unknown as TwitterBrowserPool,
			catalog: catalog as unknown as GraphqlOperationCatalog,
		});

		await expect(
			client.createPost(
				{ accountId: 'account-1', twitterUserId: '42' },
				{
					text: 'hello',
					inReplyToPostId: null,
					media: [
						{ data: new Uint8Array([1]), mediaType: 'image/png', description: null },
						{ data: new Uint8Array([2]), mediaType: 'image/png', description: 'cat' },
					],
					sensitive: false,
					quotePostUrl: null,
					editOfPostId: null,
				},
			),
		).rejects.toMatchObject({
			kind: 'rate_limited',
			message: `Rate limit for ${endpoint} is exceeded until ${now.add({ minutes: 10 }).toString()}`,
		});
		expect(fetched).toEqual([]);
		expect(lookups).toEqual([]);
	});
});
