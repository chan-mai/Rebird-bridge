// 内部ネットワーク到達防止の許可ホスト
const allowedHostSuffixes = ['x.com', 'twitter.com', 'twimg.com', 'arkoselabs.com', 'prelude.dev'];

export function isAllowedBrowserUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol === 'data:' || url.protocol === 'blob:') return true;
	if (url.protocol !== 'https:' || url.port !== '') return false;
	const hostname = url.hostname.toLowerCase();
	return allowedHostSuffixes.some(suffix => hostname === suffix || hostname.endsWith(`.${suffix}`));
}

// トークン混入回避, クエリとフラグメント除外
export function describeUrlForLog(value: string): string {
	try {
		const url = new URL(value);
		return url.host === '' ? url.protocol : `${url.protocol}//${url.host}${url.pathname}`;
	} catch {
		return 'invalid URL';
	}
}

export type SessionCookies = { signedIn: boolean; twitterUserId: string | null };

// twidの値は"u=<ユーザID>"のURLエンコード
export function parseSessionCookies(cookies: readonly { name: string; value: string }[]): SessionCookies {
	const authToken = cookies.find(cookie => cookie.name === 'auth_token');
	const twid = cookies.find(cookie => cookie.name === 'twid');
	let twitterUserId: string | null = null;
	if (twid !== undefined) {
		const match = /^"?u=(\d+)"?$/.exec(safeDecode(twid.value));
		twitterUserId = match?.[1] ?? null;
	}
	return { signedIn: authToken !== undefined && authToken.value !== '' && twitterUserId !== null, twitterUserId };
}

function safeDecode(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
