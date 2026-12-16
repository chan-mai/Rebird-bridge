import { TwitterClientError } from './errors.ts';

// Rate limit exceeded
const rateLimitedCode = 88;
// 解除時刻不明時, Xの標準の制限時間枠
const defaultBlockDuration = Temporal.Duration.from({ minutes: 15 });
// 不正なヘッダ値による長期停止防止
const maxBlockDuration = Temporal.Duration.from({ hours: 24 });
export const rateLimitHeaderNames = ['retry-after', 'x-rate-limit-limit', 'x-rate-limit-remaining', 'x-rate-limit-reset'] as const;
const graphqlPathPattern = /^\/i\/api\/graphql\/[^/]+\/([A-Za-z0-9_]+)$/;

// errorsの各要素の数値codeを個別に確認, 他の要素の形式不問
export function hasRateLimitedError(body: unknown): boolean {
	if (typeof body !== 'object' || body === null) return false;
	const errors: unknown = Reflect.get(body, 'errors');
	return (
		Array.isArray(errors) &&
		errors.some(error => typeof error === 'object' && error !== null && Reflect.get(error, 'code') === rateLimitedCode)
	);
}

// JSONでない本文はfalse
export function hasRateLimitedErrorInText(body: string): boolean {
	try {
		return hasRateLimitedError(JSON.parse(body));
	} catch {
		return false;
	}
}

// 小文字のヘッダ名とその値
export type RateLimitHeaders = Partial<Record<(typeof rateLimitHeaderNames)[number], string>>;

// sentAtは要求の送信を検知した時刻, variablesは要求のGraphQL変数
export type RateLimitObservation = {
	status: number;
	headers: RateLimitHeaders;
	sentAt: Temporal.Instant;
	variables: unknown;
};

export function pickRateLimitHeaders(read: (name: string) => string | null | undefined): RateLimitHeaders {
	const headers: RateLimitHeaders = {};
	for (const name of rateLimitHeaderNames) {
		const value = read(name);
		if (value !== null && value !== undefined) headers[name] = value;
	}
	return headers;
}

// GraphQL以外のURLはundefined
export function graphqlOperationNameOf(url: string): string | undefined {
	const parsed = URL.parse(url);
	if (parsed === null || parsed.origin !== 'https://x.com') return undefined;
	return graphqlPathPattern.exec(parsed.pathname)?.[1];
}

// GETはクエリ, POSTは本文のvariables, 解析不可時はundefined
export function graphqlRequestVariables(url: string, postData: string | null): unknown {
	try {
		if (postData !== null) {
			const body: unknown = JSON.parse(postData);
			return typeof body === 'object' && body !== null ? Reflect.get(body, 'variables') : undefined;
		}
		const query = URL.parse(url)?.searchParams.get('variables');
		return query === null || query === undefined ? undefined : JSON.parse(query);
	} catch {
		return undefined;
	}
}

// 指定した変数をすべて同じ値で含む要求のみ一致, 追加の変数は許容
export function containsVariables(actual: unknown, expected: Record<string, unknown>): boolean {
	if (typeof actual !== 'object' || actual === null) return false;
	return Object.entries(expected).every(([key, value]) => canonicalJson(Reflect.get(actual, key)) === canonicalJson(value));
}

// 制限超過時の解除時刻, 未来のretry-after, 未来のx-rate-limit-reset, 過去の値, 既定値の順
export function retryAtAfterLimit(headers: RateLimitHeaders, now: Temporal.Instant): Temporal.Instant {
	const candidates = [parseRetryAfter(headers['retry-after'], now), parseEpochSeconds(headers['x-rate-limit-reset'])].filter(
		candidate => candidate !== undefined,
	);
	const future = candidates.find(candidate => Temporal.Instant.compare(candidate, now) > 0);
	return clamp(future ?? candidates[0] ?? now.add(defaultBlockDuration), now);
}

// 残数0時のリセット時刻, それ以外はundefined
export function exhaustedUntil(headers: RateLimitHeaders, now: Temporal.Instant): Temporal.Instant | undefined {
	const reset = parseEpochSeconds(headers['x-rate-limit-reset']);
	if (headers['x-rate-limit-remaining']?.trim() !== '0' || reset === undefined) return undefined;
	return Temporal.Instant.compare(reset, now) > 0 ? clamp(reset, now) : undefined;
}

export function rateLimitError(endpoint: string, retryAt: Temporal.Instant, options?: ErrorOptions): TwitterClientError {
	return new TwitterClientError('rate_limited', `Twitter rate limit for ${endpoint} is exceeded until ${retryAt.toString()}`, {
		...options,
		retryAt,
	});
}

// アカウントとエンドポイントごとの解除時刻
export class RateLimitTracker {
	readonly #blockedUntil = new Map<string, Temporal.Instant>();
	readonly #now: () => Temporal.Instant;

	constructor(now: () => Temporal.Instant = () => Temporal.Now.instant()) {
		this.#now = now;
	}

	// 解除前は要求を送らず拒否
	assertAvailable(accountId: string, endpoint: string): void {
		const key = trackerKey(accountId, endpoint);
		const until = this.#blockedUntil.get(key);
		if (until === undefined) return;
		if (Temporal.Instant.compare(this.#now(), until) < 0) throw rateLimitError(endpoint, until);
		this.#blockedUntil.delete(key);
	}

	block(accountId: string, endpoint: string, until: Temporal.Instant): void {
		const key = trackerKey(accountId, endpoint);
		const current = this.#blockedUntil.get(key);
		if (current === undefined || Temporal.Instant.compare(until, current) > 0) this.#blockedUntil.set(key, until);
	}

	// ログインし直し, プロファイル削除時
	forget(accountId: string): void {
		const prefix = trackerKey(accountId, '');
		for (const key of this.#blockedUntil.keys()) {
			if (key.startsWith(prefix)) this.#blockedUntil.delete(key);
		}
	}
}

function trackerKey(accountId: string, endpoint: string): string {
	return `${accountId}\n${endpoint}`;
}

// 秒数形式とHTTP日付形式, RFC 9110
function parseRetryAfter(value: string | undefined, now: Temporal.Instant): Temporal.Instant | undefined {
	if (value === undefined) return undefined;
	const seconds = parseSeconds(value);
	if (seconds !== undefined) return now.add({ seconds });
	// 曜日で始まる形式のみ, 数値のみの値のDate.parse解釈防止
	if (!/^\s*[A-Za-z]/.test(value)) return undefined;
	const epochMilliseconds = Date.parse(value);
	return Number.isNaN(epochMilliseconds) ? undefined : Temporal.Instant.fromEpochMilliseconds(epochMilliseconds);
}

function canonicalJson(value: unknown): string | undefined {
	return JSON.stringify(value, (_key, nested: unknown) =>
		typeof nested === 'object' && nested !== null && !Array.isArray(nested)
			? Object.fromEntries(Object.entries(nested).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
			: nested,
	);
}

function parseSeconds(value: string | undefined): number | undefined {
	if (value === undefined || !/^\s*[0-9]{1,10}\s*$/.test(value)) return undefined;
	return Number(value);
}

function parseEpochSeconds(value: string | undefined): Temporal.Instant | undefined {
	const seconds = parseSeconds(value);
	return seconds === undefined ? undefined : Temporal.Instant.fromEpochMilliseconds(seconds * 1000);
}

// 過去時刻は1秒後, 上限超過は上限へ補正
function clamp(until: Temporal.Instant, now: Temporal.Instant): Temporal.Instant {
	const min = now.add({ seconds: 1 });
	const max = now.add(maxBlockDuration);
	if (Temporal.Instant.compare(until, min) < 0) return min;
	return Temporal.Instant.compare(until, max) > 0 ? max : until;
}
