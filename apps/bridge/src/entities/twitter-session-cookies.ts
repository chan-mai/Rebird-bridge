// ログイン維持に必要なCookieのみ保持
export type TwitterSessionCookies = { authToken: string; ct0: string; twid: string };

const cookieKeys = new Map<string, keyof TwitterSessionCookies>([
	['auth_token', 'authToken'],
	['ct0', 'ct0'],
	['twid', 'twid'],
]);
// RFC 6265のcookie-value
const cookieValuePattern = /^(?:"[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*"|[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*)$/;
const maxValueLength = 4096;

// 戻り値nullは必須Cookieの欠落または不正値
export function parseTwitterCookieHeader(header: string): TwitterSessionCookies | null {
	const found: Partial<TwitterSessionCookies> = {};
	for (const part of header
		.trim()
		.replace(/^cookie:\s*/i, '')
		.split(';')) {
		const separator = part.indexOf('=');
		if (separator === -1) continue;
		const name = part.slice(0, separator).trim();
		const value = part.slice(separator + 1).trim();
		const key = cookieKeys.get(name);
		if (key === undefined) continue;
		if (value === '' || value.length > maxValueLength || !cookieValuePattern.test(value)) return null;
		found[key] = value;
	}
	const { authToken, ct0, twid } = found;
	return authToken === undefined || ct0 === undefined || twid === undefined ? null : { authToken, ct0, twid };
}
