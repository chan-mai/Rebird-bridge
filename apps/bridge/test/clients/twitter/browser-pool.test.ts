import { describe, expect, it } from 'vitest';
import { observeResponse, routeBrowserRequest } from '../../../src/clients/twitter/browser-pool.ts';
import { TwitterRateLimits } from '../../../src/clients/twitter/rate-limit.ts';

import type { ObservedResponse } from '../../../src/clients/twitter/rate-limit.ts';
import type { Request, Response, Route } from 'playwright';

describe('routeBrowserRequest', () => {
	const now = Temporal.Instant.from('2026-12-16T00:00:00Z');
	const graphqlUrl = (queryId: string, name: string) => `https://x.com/i/api/graphql/${queryId}/${name}?variables=%7B%7D`;

	// 中断と送信の記録
	function fakeRoute(url: string): {
		route: Pick<Route, 'request' | 'continue' | 'abort'>;
		request: Request;
		result: () => string | undefined;
	} {
		let result: string | undefined;
		// 使用するメソッドのみの代替
		const request = { url: () => url } as unknown as Request;
		const route = {
			request: () => request,
			continue: async () => {
				result = 'continued';
			},
			abort: async (code?: string) => {
				result = `aborted:${code ?? ''}`;
			},
		};
		return { route, request, result: () => result };
	}

	it('制限を記録したAPIへのWebアプリ自身の要求を別のqueryIdを含め中断して記録, 別のAPIと解除時刻後の要求は送信', async () => {
		let current = now;
		const rateLimits = new TwitterRateLimits(() => current).forAccount('account-1');
		const blocked = new WeakSet<Request>();
		rateLimits.record(graphqlUrl('abc123', 'HomeTimeline'), 429, { 'retry-after': '60' });

		const limited = fakeRoute(graphqlUrl('def456', 'HomeTimeline'));
		await routeBrowserRequest(limited.route, 'account-1', rateLimits, blocked);
		expect(limited.result()).toBe('aborted:blockedbyclient');
		expect(blocked.has(limited.request)).toBe(true);

		const other = fakeRoute(graphqlUrl('abc123', 'UserTweets'));
		await routeBrowserRequest(other.route, 'account-1', rateLimits, blocked);
		expect(other.result()).toBe('continued');
		expect(blocked.has(other.request)).toBe(false);

		current = now.add({ seconds: 60 });
		const later = fakeRoute(graphqlUrl('abc123', 'HomeTimeline'));
		await routeBrowserRequest(later.route, 'account-1', rateLimits, blocked);
		expect(later.result()).toBe('continued');
	});

	it('制限中のメディアのアップロードを中断, 許可外の接続先をレート制限として記録せず中断', async () => {
		const rateLimits = new TwitterRateLimits(() => now).forAccount('account-1');
		const blocked = new WeakSet<Request>();
		rateLimits.record('https://upload.x.com/i/media/upload.json?command=INIT', 429, {});

		const upload = fakeRoute('https://upload.x.com/i/media/upload.json?command=APPEND');
		await routeBrowserRequest(upload.route, 'account-1', rateLimits, blocked);
		expect(upload.result()).toBe('aborted:blockedbyclient');

		const outside = fakeRoute('https://evil.example/collect');
		await routeBrowserRequest(outside.route, 'account-1', rateLimits, blocked);
		expect(outside.result()).toBe('aborted:blockedbyclient');
		expect(blocked.has(outside.request)).toBe(false);
	});
});

describe('observeResponse', () => {
	const now = Temporal.Instant.from('2026-12-16T00:00:00Z');

	// 本文の読み取り有無の記録
	function fakeResponse(url: string, status: number, headers: Record<string, string>, body: string) {
		const request = { url: () => url } as unknown as Request;
		let bodyRead = false;
		const response = {
			url: () => url,
			status: () => status,
			headers: () => headers,
			request: () => request,
			text: async () => {
				bodyRead = true;
				return body;
			},
		};
		// 使用するメソッドのみの代替
		return { response: response as unknown as Response, request, bodyRead: () => bodyRead };
	}

	it('Webアプリ自身のHTTP 200とコード88のGraphQL応答で当該応答のヘッダから制限を記録, 次の同じ操作を中断', async () => {
		const rateLimits = new TwitterRateLimits(() => now).forAccount('account-1');
		const observed = new WeakMap<Request, ObservedResponse>();
		const { response, request } = fakeResponse(
			'https://x.com/i/api/graphql/abc123/HomeTimeline?variables=%7B%7D',
			200,
			{ 'retry-after': '120' },
			'{"errors":[{"code":88,"message":"Rate limit exceeded"}]}',
		);

		await observeResponse(response, rateLimits, observed, now);

		expect(observed.get(request)).toMatchObject({ status: 200, headers: { 'retry-after': '120' }, receivedAt: now });
		await expect(observed.get(request)?.rejectedByCode).resolves.toBe(true);
		expect(rateLimits.limitedUntil('graphql/HomeTimeline')).toEqual(now.add({ seconds: 120 }));
		const next = { url: () => 'https://x.com/i/api/graphql/abc123/HomeTimeline?variables=%7B%22a%22%3A1%7D' } as unknown as Request;
		let result: string | undefined;
		const route = {
			request: () => next,
			continue: async () => {
				result = 'continued';
			},
			abort: async () => {
				result = 'aborted';
			},
		};
		await routeBrowserRequest(route, 'account-1', rateLimits, new WeakSet());
		expect(result).toBe('aborted');
	});

	it('429以外の非成功のGraphQL応答のコード88で制限を記録し次の同じ操作を中断, データ付きは未反映と確定しない', async () => {
		const rateLimits = new TwitterRateLimits(() => now).forAccount('account-1');
		const observed = new WeakMap<Request, ObservedResponse>();
		const rejected = fakeResponse(
			'https://x.com/i/api/graphql/abc123/CreateTweet',
			403,
			{ 'retry-after': '300' },
			'{"errors":[{"code":88}]}',
		);
		const partial = fakeResponse('https://x.com/i/api/graphql/abc123/TweetDetail', 500, {}, '{"data":{},"errors":[{"code":88}]}');

		await observeResponse(rejected.response, rateLimits, observed, now);
		await observeResponse(partial.response, rateLimits, observed, now);

		await expect(observed.get(rejected.request)?.rejectedByCode).resolves.toBe(true);
		await expect(observed.get(partial.request)?.rejectedByCode).resolves.toBe(false);
		expect(rateLimits.limitedUntil('graphql/CreateTweet')).toEqual(now.add({ minutes: 5 }));
		expect(rateLimits.limitedUntil('graphql/TweetDetail')).toEqual(now.add({ minutes: 15 }));
		let result: string | undefined;
		const next = { url: () => 'https://x.com/i/api/graphql/abc123/CreateTweet' } as unknown as Request;
		await routeBrowserRequest(
			{
				request: () => next,
				continue: async () => {
					result = 'continued';
				},
				abort: async () => {
					result = 'aborted';
				},
			},
			'account-1',
			rateLimits,
			new WeakSet(),
		);
		expect(result).toBe('aborted');
	});

	it('コード88のない成功応答とGraphQL以外の応答で制限を記録せず, GraphQL以外の本文は読まない', async () => {
		const rateLimits = new TwitterRateLimits(() => now).forAccount('account-1');
		const observed = new WeakMap<Request, ObservedResponse>();
		const graphql = fakeResponse('https://x.com/i/api/graphql/abc123/UserTweets', 200, {}, '{"data":{}}');
		const upload = fakeResponse('https://upload.x.com/i/media/upload.json', 200, {}, '{"errors":[{"code":88}]}');

		await observeResponse(graphql.response, rateLimits, observed, now);
		await observeResponse(upload.response, rateLimits, observed, now);

		expect(rateLimits.limitedUntil('graphql/UserTweets')).toBeUndefined();
		expect(rateLimits.limitedUntil('upload.x.com/i/media/upload.json')).toBeUndefined();
		expect(upload.bodyRead()).toBe(false);
	});
});
