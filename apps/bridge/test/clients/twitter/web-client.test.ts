import { describe, expect, it } from 'vitest';
import { toBrowserCookies } from '../../../src/clients/twitter/web-client.ts';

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
