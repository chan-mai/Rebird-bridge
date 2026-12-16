import { describe, expect, it } from 'vitest';
import {
	containsVariables,
	exhaustedUntil,
	graphqlOperationNameOf,
	graphqlRequestVariables,
	hasRateLimitedError,
	hasRateLimitedErrorInText,
	pickRateLimitHeaders,
	RateLimitTracker,
	retryAtAfterLimit,
} from '../../../src/clients/twitter/rate-limit.ts';

const now = Temporal.Instant.from('2026-12-16T00:00:00Z');
const epochSeconds = (instant: Temporal.Instant) => String(instant.epochMilliseconds / 1000);

describe('hasRateLimitedError', () => {
	it('errorsの各要素の数値codeを個別に確認, 他の要素の形式に関係なくコード88を検出', () => {
		expect(hasRateLimitedError({ errors: [{ code: 88 }] })).toBe(true);
		expect(hasRateLimitedError({ errors: [null, 'x', { message: 1 }, { code: 88 }] })).toBe(true);
		expect(hasRateLimitedError({ errors: [{ code: '88' }, { code: 32, message: 'x' }] })).toBe(false);
		expect(hasRateLimitedError({ errors: { code: 88 } })).toBe(false);
		expect(hasRateLimitedErrorInText('{"errors":[{"code":88},{"code":"bad"}]}')).toBe(true);
		expect(hasRateLimitedErrorInText('Rate limit exceeded')).toBe(false);
	});
});

describe('retryAtAfterLimit', () => {
	it('retry-after, x-rate-limit-reset, 既定の15分の順に解除時刻を決定', () => {
		const reset = now.add({ minutes: 5 });

		expect(retryAtAfterLimit({ 'retry-after': '42', 'x-rate-limit-reset': epochSeconds(reset) }, now)).toEqual(now.add({ seconds: 42 }));
		expect(retryAtAfterLimit({ 'x-rate-limit-reset': epochSeconds(reset) }, now)).toEqual(reset);
		expect(retryAtAfterLimit({}, now)).toEqual(now.add({ minutes: 15 }));
	});

	it('過去のリセット時刻を1秒後, 24時間を超える値を24時間後へ補正, 数値でない値を無視', () => {
		expect(retryAtAfterLimit({ 'x-rate-limit-reset': epochSeconds(now.subtract({ minutes: 1 })) }, now)).toEqual(now.add({ seconds: 1 }));
		expect(retryAtAfterLimit({ 'retry-after': '999999' }, now)).toEqual(now.add({ hours: 24 }));
		expect(retryAtAfterLimit({ 'retry-after': 'soon' }, now)).toEqual(now.add({ minutes: 15 }));
	});

	it('HTTP日付形式のretry-afterが既定の15分より後の時はその時刻を解除時刻として使用', () => {
		const later = now.add({ minutes: 30 });
		const httpDate = new Date(later.epochMilliseconds).toUTCString();

		expect(retryAtAfterLimit({ 'retry-after': httpDate }, now)).toEqual(later);
		expect(retryAtAfterLimit({ 'retry-after': new Date(now.add({ hours: 30 }).epochMilliseconds).toUTCString() }, now)).toEqual(
			now.add({ hours: 24 }),
		);
	});

	it('retry-afterだけが期限切れの時は未来のx-rate-limit-resetを使用, 両方過去の時は1秒後', () => {
		const reset = epochSeconds(now.add({ minutes: 10 }));
		const expired = new Date(now.subtract({ minutes: 1 }).epochMilliseconds).toUTCString();

		expect(retryAtAfterLimit({ 'retry-after': expired, 'x-rate-limit-reset': reset }, now)).toEqual(now.add({ minutes: 10 }));
		expect(retryAtAfterLimit({ 'retry-after': '0', 'x-rate-limit-reset': reset }, now)).toEqual(now.add({ minutes: 10 }));
		expect(retryAtAfterLimit({ 'retry-after': expired, 'x-rate-limit-reset': epochSeconds(now.subtract({ minutes: 2 })) }, now)).toEqual(
			now.add({ seconds: 1 }),
		);
	});
});

describe('graphqlRequestVariables', () => {
	it('GETはクエリ, POSTは本文のvariablesを解析, 解析不可時はundefined', () => {
		const url = `https://x.com/i/api/graphql/q/TweetDetail?variables=${encodeURIComponent('{"focalTweetId":"1"}')}`;

		expect(graphqlRequestVariables(url, null)).toEqual({ focalTweetId: '1' });
		expect(graphqlRequestVariables('https://x.com/i/api/graphql/q/FavoriteTweet', '{"variables":{"tweet_id":"2"}}')).toEqual({
			tweet_id: '2',
		});
		expect(graphqlRequestVariables('https://x.com/i/api/graphql/q/FavoriteTweet', 'not json')).toBeUndefined();
	});
});

describe('containsVariables', () => {
	it('指定した変数がキーの順序に関係なく一致する時のみ一致, 要求側の追加の変数は許容', () => {
		expect(containsVariables({ tweet_id: '1', extra: true, media: { b: 1, a: 2 } }, { tweet_id: '1', media: { a: 2, b: 1 } })).toBe(true);
		expect(containsVariables({ tweet_id: '2' }, { tweet_id: '1' })).toBe(false);
		expect(containsVariables(undefined, { tweet_id: '1' })).toBe(false);
	});
});

describe('exhaustedUntil', () => {
	it('残数0かつ未来のリセット時刻の時のみリセット時刻を返却', () => {
		const reset = epochSeconds(now.add({ minutes: 3 }));

		expect(exhaustedUntil({ 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': reset }, now)).toEqual(now.add({ minutes: 3 }));
		expect(exhaustedUntil({ 'x-rate-limit-remaining': '1', 'x-rate-limit-reset': reset }, now)).toBeUndefined();
		expect(exhaustedUntil({ 'x-rate-limit-remaining': '0' }, now)).toBeUndefined();
		expect(
			exhaustedUntil({ 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': epochSeconds(now.subtract({ seconds: 1 })) }, now),
		).toBeUndefined();
	});
});

describe('graphqlOperationNameOf', () => {
	it('x.comのGraphQLエンドポイントのみ操作名を返却', () => {
		expect(graphqlOperationNameOf('https://x.com/i/api/graphql/abc-123/TweetDetail?variables=%7B%7D')).toBe('TweetDetail');
		expect(graphqlOperationNameOf('https://x.com/i/api/1.1/media/metadata/create.json')).toBeUndefined();
		expect(graphqlOperationNameOf('https://example.com/i/api/graphql/abc/TweetDetail')).toBeUndefined();
	});
});

describe('pickRateLimitHeaders', () => {
	it('レート制限ヘッダのうち存在する値のみ収集', () => {
		const headers: Record<string, string> = { 'x-rate-limit-remaining': '3', 'content-type': 'application/json' };

		expect(pickRateLimitHeaders(name => headers[name])).toEqual({ 'x-rate-limit-remaining': '3' });
	});
});

describe('RateLimitTracker', () => {
	it('解除時刻までアカウントとエンドポイントの組を拒否, 解除後と別の組は許可', () => {
		let current = now;
		const tracker = new RateLimitTracker(() => current);
		tracker.block('a', 'TweetDetail', now.add({ minutes: 1 }));

		expect(() => tracker.assertAvailable('a', 'TweetDetail')).toThrow(
			expect.objectContaining({ kind: 'rate_limited', retryAt: now.add({ minutes: 1 }) }),
		);
		expect(() => tracker.assertAvailable('a', 'Favoriters')).not.toThrow();
		expect(() => tracker.assertAvailable('b', 'TweetDetail')).not.toThrow();
		current = now.add({ minutes: 1 });
		expect(() => tracker.assertAvailable('a', 'TweetDetail')).not.toThrow();
	});

	it('より早い解除時刻で短縮せず, forgetでアカウントの記録を削除', () => {
		const tracker = new RateLimitTracker(() => now);
		tracker.block('a', 'TweetDetail', now.add({ minutes: 10 }));
		tracker.block('a', 'TweetDetail', now.add({ minutes: 1 }));

		expect(() => tracker.assertAvailable('a', 'TweetDetail')).toThrow(expect.objectContaining({ retryAt: now.add({ minutes: 10 }) }));
		tracker.forget('a');
		expect(() => tracker.assertAvailable('a', 'TweetDetail')).not.toThrow();
	});
});
