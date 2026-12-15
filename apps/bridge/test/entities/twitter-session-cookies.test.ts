import { describe, expect, it } from 'vitest';
import { parseTwitterCookieHeader } from '../../src/entities/twitter-session-cookies.ts';

describe('parseTwitterCookieHeader', () => {
	it('コピーされたCookieヘッダからセッション用Cookieだけを抽出', () => {
		expect(parseTwitterCookieHeader('cookie: guest_id=v1%3A1; auth_token=abc123; ct0=def456; twid="u=1234"; lang=ja')).toEqual({
			authToken: 'abc123',
			ct0: 'def456',
			twid: '"u=1234"',
		});
	});

	it.each([
		['twidの欠落', 'auth_token=abc; ct0=def'],
		['空の値', 'auth_token=; ct0=def; twid=u%3D1'],
		['空白を含む値', 'auth_token=a b; ct0=def; twid=u%3D1'],
		['カンマを含む値', 'auth_token=a,b; ct0=def; twid=u%3D1'],
		['Cookieヘッダ以外の文字列', 'abc'],
	])('%sでnullを返却', (_name, header) => {
		expect(parseTwitterCookieHeader(header)).toBeNull();
	});
});
