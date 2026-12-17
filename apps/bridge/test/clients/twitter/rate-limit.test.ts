import { describe, expect, it } from 'vitest';
import {
	hasRateLimitedError,
	parseHttpDate,
	rateLimitEndpoint,
	readRateLimit,
	TwitterRateLimits,
} from '../../../src/clients/twitter/rate-limit.ts';

const now = Temporal.Instant.from('2026-12-16T00:00:00Z');
const epoch = (instant: Temporal.Instant) => String(instant.epochMilliseconds / 1000);

describe('readRateLimit', () => {
	it('429はretry-after, 残数0のreset, x-rate-limit-reset, 既定の15分の順に再開時刻を決定', () => {
		const reset = now.add({ minutes: 3 });
		expect(readRateLimit(429, { 'retry-after': '42', 'x-rate-limit-reset': epoch(reset) }, now)).toEqual(now.add({ seconds: 42 }));
		expect(
			readRateLimit(
				429,
				{
					'x-rate-limit-remaining': '5',
					'x-rate-limit-reset': epoch(reset),
					'x-user-limit-24hour-remaining': '0',
					'x-user-limit-24hour-reset': epoch(now.add({ hours: 5 })),
				},
				now,
			),
		).toEqual(now.add({ hours: 5 }));
		expect(readRateLimit(429, { 'x-rate-limit-reset': epoch(reset) }, now)).toEqual(reset);
		expect(readRateLimit(429, {}, now)).toEqual(now.add({ minutes: 15 }));
	});

	it('429で明示された解除時刻がすべて経過済みの時null, retry-after: 0でも将来のresetは採用', () => {
		const past = epoch(now.subtract({ minutes: 1 }));
		expect(readRateLimit(429, { 'retry-after': '0' }, now)).toBeNull();
		expect(readRateLimit(429, { 'x-rate-limit-reset': past }, now)).toBeNull();
		expect(readRateLimit(429, { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': past }, now)).toBeNull();
		expect(readRateLimit(429, { 'retry-after': '0', 'x-rate-limit-reset': epoch(now.add({ minutes: 4 })) }, now)).toEqual(
			now.add({ minutes: 4 }),
		);
	});

	it('retry-after: 0と解除時刻不明の枯渇枠の併記で既定の15分を適用せず停止なし', () => {
		const headers = { 'retry-after': '0', 'x-user-limit-24hour-remaining': '0' };
		expect(readRateLimit(429, headers, now)).toBeNull();
		expect(readRateLimit(200, headers, now)).toBeUndefined();
		expect(
			readRateLimit(429, { ...headers, 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': epoch(now.add({ minutes: 2 })) }, now),
		).toEqual(now.add({ minutes: 2 }));
	});

	it('429以外は残数0の時だけresetまで制限, 残数ありと過去のresetはundefined', () => {
		const reset = now.add({ minutes: 10 });
		expect(readRateLimit(200, { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': epoch(reset) }, now)).toEqual(reset);
		expect(readRateLimit(200, { 'x-rate-limit-remaining': '1', 'x-rate-limit-reset': epoch(reset) }, now)).toBeUndefined();
		expect(
			readRateLimit(200, { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': epoch(now.subtract({ seconds: 1 })) }, now),
		).toBeUndefined();
		expect(readRateLimit(500, {}, now)).toBeUndefined();
	});

	it('HTTP日時形式のretry-afterを採用, 過去の日時と解釈できない値は他のヘッダか既定の15分', () => {
		expect(readRateLimit(429, { 'retry-after': 'Wed, 16 Dec 2026 00:30:00 GMT' }, now)).toEqual(now.add({ minutes: 30 }));
		expect(
			readRateLimit(429, { 'retry-after': 'Tue, 15 Dec 2026 23:00:00 GMT', 'x-rate-limit-reset': epoch(now.add({ minutes: 4 })) }, now),
		).toEqual(now.add({ minutes: 4 }));
		expect(readRateLimit(429, { 'retry-after': 'soon' }, now)).toEqual(now.add({ minutes: 15 }));
	});

	it('負数とHTTP日時以外の日付文字列のretry-afterを不正値として既定の15分, 旧形式のHTTP日時は採用', () => {
		expect(readRateLimit(429, { 'retry-after': '-5' }, now)).toEqual(now.add({ minutes: 15 }));
		expect(readRateLimit(429, { 'retry-after': '2026-12-15' }, now)).toEqual(now.add({ minutes: 15 }));
		expect(readRateLimit(429, { 'retry-after': 'Wednesday, 16-Dec-26 00:30:00 GMT' }, now)).toEqual(now.add({ minutes: 30 }));
		expect(readRateLimit(429, { 'retry-after': 'Wed Dec 16 00:30:00 2026' }, now)).toEqual(now.add({ minutes: 30 }));
	});

	it('429で解除時刻不明の消費済みの枠がある時別の枠の過去時刻より既定の15分を優先', () => {
		expect(
			readRateLimit(
				429,
				{
					'x-rate-limit-remaining': '0',
					'x-rate-limit-reset': epoch(now.subtract({ minutes: 1 })),
					'x-user-limit-24hour-remaining': '0',
				},
				now,
			),
		).toEqual(now.add({ minutes: 15 }));
	});

	it('retry-afterと残数0の枠のresetの併記で最も遅い時刻, 残数0未確認のresetはretry-afterを優先', () => {
		const headers = {
			'retry-after': '60',
			'x-user-limit-24hour-remaining': '0',
			'x-user-limit-24hour-reset': epoch(now.add({ hours: 3 })),
		};
		expect(readRateLimit(429, headers, now)).toEqual(now.add({ hours: 3 }));
		expect(readRateLimit(200, headers, now)).toEqual(now.add({ hours: 3 }));
		expect(
			readRateLimit(
				429,
				{ 'retry-after': '600', 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': epoch(now.add({ minutes: 2 })) },
				now,
			),
		).toEqual(now.add({ minutes: 10 }));
		expect(readRateLimit(429, { 'retry-after': '60', 'x-rate-limit-reset': epoch(now.add({ minutes: 30 })) }, now)).toEqual(
			now.add({ seconds: 60 }),
		);
	});

	it('24時間を超える再開時刻を24時間後へ短縮', () => {
		expect(readRateLimit(429, { 'retry-after': String(7 * 86_400) }, now)).toEqual(now.add({ hours: 24 }));
		expect(readRateLimit(429, { 'retry-after': 'Wed, 23 Dec 2026 00:00:00 GMT' }, now)).toEqual(now.add({ hours: 24 }));
	});

	it('429以外で残数0のresetが欠落または解釈不能の時retry-after, なければ既定の15分', () => {
		expect(readRateLimit(200, { 'x-rate-limit-remaining': '0' }, now)).toEqual(now.add({ minutes: 15 }));
		expect(readRateLimit(200, { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': 'soon' }, now)).toEqual(now.add({ minutes: 15 }));
		expect(readRateLimit(200, { 'x-user-limit-24hour-remaining': '0', 'retry-after': '90' }, now)).toEqual(now.add({ seconds: 90 }));
	});

	it('retry-afterがない時解除時刻不明の枯渇枠の既定の15分と他の枠の未来のresetのうち遅い方を採用', () => {
		const headers = {
			'x-rate-limit-remaining': '0',
			'x-rate-limit-reset': epoch(now.add({ minutes: 1 })),
			'x-user-limit-24hour-remaining': '0',
		};
		expect(readRateLimit(429, headers, now)).toEqual(now.add({ minutes: 15 }));
		expect(readRateLimit(200, headers, now)).toEqual(now.add({ minutes: 15 }));
		const longer = { ...headers, 'x-rate-limit-reset': epoch(now.add({ minutes: 40 })) };
		expect(readRateLimit(429, longer, now)).toEqual(now.add({ minutes: 40 }));
		expect(readRateLimit(200, longer, now)).toEqual(now.add({ minutes: 40 }));
	});

	it('429以外で残数0のresetが経過済みでも未来のretry-afterを採用, 経過済みのresetだけなら停止なし', () => {
		const past = epoch(now.subtract({ minutes: 1 }));
		expect(readRateLimit(200, { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': past, 'retry-after': '90' }, now)).toEqual(
			now.add({ seconds: 90 }),
		);
		expect(readRateLimit(200, { 'x-rate-limit-remaining': '0', 'x-rate-limit-reset': past }, now)).toBeUndefined();
		expect(readRateLimit(200, { 'x-rate-limit-remaining': '3', 'retry-after': '90' }, now)).toBeUndefined();
	});
});

describe('parseHttpDate', () => {
	it('IMF-fixdate, rfc850-date, asctime-dateを同じ時刻として解析', () => {
		const expected = Temporal.Instant.from('2026-12-16T00:30:05Z');
		expect(parseHttpDate('Wed, 16 Dec 2026 00:30:05 GMT', now)).toEqual(expected);
		expect(parseHttpDate('Wednesday, 16-Dec-26 00:30:05 GMT', now)).toEqual(expected);
		expect(parseHttpDate('Wed Dec 16 00:30:05 2026', now)).toEqual(expected);
		expect(parseHttpDate('Sun Nov  6 08:49:37 1994', now)).toEqual(Temporal.Instant.from('1994-11-06T08:49:37Z'));
		expect(parseHttpDate('Sunday, 06-Nov-94 08:49:37 GMT', now)).toEqual(Temporal.Instant.from('1994-11-06T08:49:37Z'));
	});

	it('存在しない日付, 不明な月名, 形式外の文字列をundefined', () => {
		expect(parseHttpDate('Wed, 31 Feb 2026 00:00:00 GMT', now)).toBeUndefined();
		expect(parseHttpDate('Wed, 16 Foo 2026 00:00:00 GMT', now)).toBeUndefined();
		expect(parseHttpDate('2026-12-16T00:30:05Z', now)).toBeUndefined();
		expect(parseHttpDate('Wed, 16 Dec 2026 00:30:05 +0000', now)).toBeUndefined();
	});
});

describe('hasRateLimitedError', () => {
	it('errorsにコード88を含む応答だけをmessageの有無に関わらず検出', () => {
		expect(hasRateLimitedError({ data: {}, errors: [{ code: 88, message: 'Rate limit exceeded' }] })).toBe(true);
		expect(hasRateLimitedError({ errors: [{ code: 88 }] })).toBe(true);
		expect(hasRateLimitedError({ errors: [{ code: 144 }] })).toBe(false);
		expect(hasRateLimitedError({ data: { code: 88 } })).toBe(false);
		expect(hasRateLimitedError(undefined)).toBe(false);
	});
});

describe('rateLimitEndpoint', () => {
	it('GraphQLは操作名, メディアのアップロードとREST APIはホストとパスで識別', () => {
		expect(rateLimitEndpoint('https://x.com/i/api/graphql/abc123/UserTweets?variables=%7B%7D')).toBe('graphql/UserTweets');
		expect(rateLimitEndpoint('https://upload.x.com/i/media/upload.json?command=INIT')).toBe('upload.x.com/i/media/upload.json');
		expect(rateLimitEndpoint('https://x.com/i/api/1.1/media/metadata/create.json')).toBe('x.com/i/api/1.1/media/metadata/create.json');
	});

	it('API以外のURLとHTTPS以外のURLをundefinedとして除外', () => {
		expect(rateLimitEndpoint('https://x.com/home')).toBeUndefined();
		expect(rateLimitEndpoint('https://abs.twimg.com/responsive-web/client-web/main.js')).toBeUndefined();
		expect(rateLimitEndpoint('http://x.com/i/api/graphql/abc123/UserTweets')).toBeUndefined();
		expect(rateLimitEndpoint('not a url')).toBeUndefined();
	});
});

describe('TwitterRateLimits', () => {
	const url = 'https://x.com/i/api/graphql/abc123/Favoriters';

	it('429の受信後は再開時刻まで制限中, 再開時刻の経過後に解除', () => {
		let current = now;
		const limits = new TwitterRateLimits(() => current);
		const account = limits.forAccount('account-1');

		account.record(url, 429, { 'retry-after': '60' });

		expect(account.limitedUntil('graphql/Favoriters')).toEqual(now.add({ seconds: 60 }));
		expect(account.limitedUntil('graphql/Retweeters')).toBeUndefined();
		expect(limits.forAccount('account-2').limitedUntil('graphql/Favoriters')).toBeUndefined();
		current = now.add({ seconds: 60 });
		expect(account.limitedUntil('graphql/Favoriters')).toBeUndefined();
	});

	it('forgetで指定したアカウントの記録だけを削除', () => {
		const limits = new TwitterRateLimits(() => now);
		limits.forAccount('account-1').record(url, 429, { 'retry-after': '60' });
		limits.forAccount('account-2').record(url, 429, { 'retry-after': '60' });

		limits.forget('account-1');

		expect(limits.forAccount('account-1').limitedUntil('graphql/Favoriters')).toBeUndefined();
		expect(limits.forAccount('account-2').limitedUntil('graphql/Favoriters')).toEqual(now.add({ seconds: 60 }));
	});

	it('429の後の制限ヘッダなしと残数ありの成功応答, より早いresetで解除時刻を短縮しない', () => {
		const account = new TwitterRateLimits(() => now).forAccount('account-1');
		account.record(url, 429, { 'retry-after': '600' });

		account.record(url, 200, {});
		account.record(url, 200, { 'x-rate-limit-remaining': '10', 'x-rate-limit-reset': epoch(now.add({ minutes: 15 })) });
		account.record(url, 429, { 'retry-after': '60' });

		expect(account.limitedUntil('graphql/Favoriters')).toEqual(now.add({ minutes: 10 }));
	});

	it('rejectは当該応答のretry-afterをHTTP 200含め採用, 応答不明時は記録済みか既定の15分', () => {
		const account = new TwitterRateLimits(() => now).forAccount('account-1');
		account.record(url, 429, { 'retry-after': '120' });

		expect(account.reject('graphql/Retweeters', { status: 200, headers: { 'retry-after': '90' }, receivedAt: now })).toEqual(
			now.add({ seconds: 90 }),
		);
		expect(account.reject('graphql/Favoriters', undefined)).toEqual(now.add({ minutes: 2 }));
		expect(account.reject('graphql/UserTweets', undefined)).toEqual(now.add({ minutes: 15 }));
		expect(account.limitedUntil('graphql/UserTweets')).toEqual(now.add({ minutes: 15 }));
	});

	it('rejectは明示された解除時刻が経過済みの応答とretry-after: 0で新たな停止を設定しない', () => {
		const account = new TwitterRateLimits(() => now).forAccount('account-1');
		const past = epoch(now.subtract({ minutes: 1 }));
		account.record('https://upload.x.com/i/media/upload.json', 429, { 'x-rate-limit-reset': past });

		expect(
			account.reject('upload.x.com/i/media/upload.json', { status: 429, headers: { 'x-rate-limit-reset': past }, receivedAt: now }),
		).toBeUndefined();
		expect(account.reject('graphql/Favoriters', { status: 429, headers: { 'retry-after': '0' }, receivedAt: now })).toBeUndefined();
		expect(account.limitedUntil('upload.x.com/i/media/upload.json')).toBeUndefined();
		expect(account.limitedUntil('graphql/Favoriters')).toBeUndefined();
	});
});
