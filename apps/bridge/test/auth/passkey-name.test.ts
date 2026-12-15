import { describe, expect, it } from 'vitest';
import { describePasskeyDevice } from '../../src/auth/passkey-name.ts';

describe('describePasskeyDevice', () => {
	it.each([
		[
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36',
			'Chrome (macOS)',
		],
		[
			'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15',
			'Safari (macOS)',
		],
		[
			'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1',
			'Safari (iOS)',
		],
		[
			'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/160.0.0.0 Mobile/15E148 Safari/604.1',
			'Chrome (iOS)',
		],
		[
			'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36 Edg/160.0.0.0',
			'Edge (Windows)',
		],
		['Mozilla/5.0 (X11; Linux x86_64; rv:150.0) Gecko/20100101 Firefox/150.0', 'Firefox (Linux)'],
		[
			'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Mobile Safari/537.36',
			'Chrome (Android)',
		],
	])('%sのデバイス名を%sと判定', (userAgent, expected) => {
		expect(describePasskeyDevice(userAgent)).toBe(expected);
	});

	it('ブラウザが不明なUser-Agentは判明したOSだけを返却', () => {
		expect(describePasskeyDevice('curl/8.0 (Windows)')).toBe('Windows');
	});

	it('不明なUser-Agentとnullでundefinedを返却', () => {
		expect(describePasskeyDevice('curl/8.0')).toBeUndefined();
		expect(describePasskeyDevice(null)).toBeUndefined();
	});
});
