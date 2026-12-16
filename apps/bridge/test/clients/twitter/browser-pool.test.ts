import { describe, expect, it } from 'vitest';
import { routeBrowserRequest } from '../../../src/clients/twitter/browser-pool.ts';
import { TwitterRateLimits } from '../../../src/clients/twitter/rate-limit.ts';

import type { Request, Route } from 'playwright';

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
