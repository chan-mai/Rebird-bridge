import { describe, expect, it } from 'vitest';
import { describeUrlForLog, isAllowedBrowserUrl, parseSessionCookies } from '../../../src/clients/twitter/browser-policy.ts';

describe('isAllowedBrowserUrl', () => {
	it.each([
		['https://x.com/home', true],
		['https://api.x.com/graphql', true],
		['https://abs.twimg.com/responsive-web/main.js', true],
		['https://twitter.com/', true],
		['https://client-api.arkoselabs.com/v2/', true],
		['https://edge.prelude.dev/v1/signals', true],
		['https://prelude.dev.evil.example/', false],
		['data:image/png;base64,AAAA', true],
		['blob:https://x.com/0000', true],
		['http://x.com/', false],
		['https://x.com:8443/', false],
		['https://evilx.com/', false],
		['https://x.com.evil.example/', false],
		['https://127.0.0.1/', false],
		['https://localhost/', false],
		['file:///etc/passwd', false],
		['not a url', false],
	])('%sの許可判定が%s', (url, expected) => {
		expect(isAllowedBrowserUrl(url)).toBe(expected);
	});
});

describe('parseSessionCookies', () => {
	it('エンコード済みと平文のtwid CookieからユーザーIDを読み取り', () => {
		expect(
			parseSessionCookies([
				{ name: 'auth_token', value: 'token' },
				{ name: 'twid', value: '"u%3D1234567890"' },
			]),
		).toEqual({ signedIn: true, twitterUserId: '1234567890' });
		expect(
			parseSessionCookies([
				{ name: 'auth_token', value: 'token' },
				{ name: 'twid', value: 'u=42' },
			]),
		).toEqual({ signedIn: true, twitterUserId: '42' });
	});

	it('auth_tokenの欠落または不正なtwidで未ログインと判定', () => {
		expect(parseSessionCookies([{ name: 'twid', value: 'u%3D1' }])).toEqual({ signedIn: false, twitterUserId: '1' });
		expect(
			parseSessionCookies([
				{ name: 'auth_token', value: '' },
				{ name: 'twid', value: 'u%3D1' },
			]),
		).toEqual({ signedIn: false, twitterUserId: '1' });
		expect(
			parseSessionCookies([
				{ name: 'auth_token', value: 'token' },
				{ name: 'twid', value: 'u%3Dabc' },
			]),
		).toEqual({
			signedIn: false,
			twitterUserId: null,
		});
		expect(
			parseSessionCookies([
				{ name: 'auth_token', value: 'token' },
				{ name: 'twid', value: '%E0%A4%A' },
			]),
		).toEqual({
			signedIn: false,
			twitterUserId: null,
		});
		expect(parseSessionCookies([])).toEqual({ signedIn: false, twitterUserId: null });
	});
});

describe('describeUrlForLog', () => {
	it.each([
		['https://edge.prelude.dev/v1/signals?token=secret#frag', 'https://edge.prelude.dev/v1/signals'],
		['http://127.0.0.1:8081/api/activity', 'http://127.0.0.1:8081/api/activity'],
		['file:///etc/passwd', 'file:'],
		['not a url', 'invalid URL'],
	])('%sからクエリとフラグメントを除いたログ表現(%s)を生成', (url, expected) => {
		expect(describeUrlForLog(url)).toBe(expected);
	});
});
