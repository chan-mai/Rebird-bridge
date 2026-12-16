import { TwitterClientError } from './errors.ts';

// retry-afterとresetのない429の待機時間, Xの制限枠15分
const defaultBackoff = Temporal.Duration.from({ minutes: 15 });
// 不正なresetによる長期停止防止
const maxBackoff = Temporal.Duration.from({ hours: 24 });
const limitHeaderPrefixes = ['x-rate-limit', 'x-user-limit-24hour', 'x-app-limit-24hour'] as const;
const graphqlPathPattern = /^\/i\/api\/graphql\/[^/]+\/([^/]+)$/;
const integerPattern = /^[0-9]{1,12}$/;

// ヘッダ名は小文字
export type ResponseHeaders = Readonly<Record<string, string>>;

// 制限中の再開時刻, 429以外で残数ありはundefined
export function readRateLimit(status: number, headers: ResponseHeaders, now: Temporal.Instant): Temporal.Instant | undefined {
	const exhausted = limitHeaderPrefixes.flatMap(prefix => {
		const reset = parseEpochSeconds(headers[`${prefix}-reset`]);
		return parseInteger(headers[`${prefix}-remaining`]) === 0 && reset !== undefined && isAfter(reset, now) ? [reset] : [];
	});
	let resetAt: Temporal.Instant | undefined;
	if (status === 429) {
		const retryAfter = parseInteger(headers['retry-after']);
		const windowReset = parseEpochSeconds(headers['x-rate-limit-reset']);
		resetAt =
			retryAfter !== undefined && retryAfter > 0
				? now.add({ seconds: retryAfter })
				: (latest(exhausted) ?? (windowReset !== undefined && isAfter(windowReset, now) ? windowReset : now.add(defaultBackoff)));
	} else {
		resetAt = latest(exhausted);
	}
	if (resetAt === undefined || !isAfter(resetAt, now)) return undefined;
	const limit = now.add(maxBackoff);
	return isAfter(resetAt, limit) ? limit : resetAt;
}

// GraphQLは操作名, その他はホストとパス
export function rateLimitEndpoint(url: string): string | undefined {
	const parsed = URL.parse(url);
	if (parsed?.protocol !== 'https:') return undefined;
	if (parsed.host === 'x.com' && parsed.pathname.startsWith('/i/api/')) {
		const operation = graphqlPathPattern.exec(parsed.pathname)?.[1];
		return operation === undefined ? `x.com${parsed.pathname}` : graphqlEndpoint(operation);
	}
	if (parsed.host === 'upload.x.com' && parsed.pathname.startsWith('/i/media/')) return `upload.x.com${parsed.pathname}`;
	return undefined;
}

export function graphqlEndpoint(operationName: string): string {
	return `graphql/${operationName}`;
}

export function rateLimitedError(endpoint: string, resetAt: Temporal.Instant | undefined, options?: ErrorOptions): TwitterClientError {
	const until = resetAt === undefined ? '' : ` until ${resetAt.toString()}`;
	return new TwitterClientError('rate_limited', `Rate limit for ${endpoint} is exceeded${until}`, options);
}

export type AccountRateLimits = {
	record: (url: string, status: number, headers: ResponseHeaders) => void;
	limitedUntil: (endpoint: string) => Temporal.Instant | undefined;
	// 以降の429受信の判定用
	checkpoint: () => number;
	rejectedSince: (endpoint: string, checkpoint: number) => boolean;
};

// アカウントとエンドポイントごとの制限状態, ブラウザ終了後も保持
export class TwitterRateLimits {
	readonly #now: () => Temporal.Instant;
	readonly #resets = new Map<string, Temporal.Instant>();
	// 429受信時の通番
	readonly #rejections = new Map<string, number>();
	#sequence = 0;

	constructor(now: () => Temporal.Instant = () => Temporal.Now.instant()) {
		this.#now = now;
	}

	forAccount(accountId: string): AccountRateLimits {
		const key = (endpoint: string) => `${accountId}\n${endpoint}`;
		return {
			record: (url, status, headers) => {
				const endpoint = rateLimitEndpoint(url);
				if (endpoint !== undefined) this.#record(key(endpoint), status, headers);
			},
			limitedUntil: endpoint => this.#limitedUntil(key(endpoint)),
			checkpoint: () => this.#sequence,
			rejectedSince: (endpoint, checkpoint) => (this.#rejections.get(key(endpoint)) ?? 0) > checkpoint,
		};
	}

	#record(key: string, status: number, headers: ResponseHeaders): void {
		if (status === 429) this.#rejections.set(key, ++this.#sequence);
		const resetAt = readRateLimit(status, headers, this.#now());
		if (resetAt !== undefined) this.#resets.set(key, resetAt);
		else if (status >= 200 && status < 300) this.#resets.delete(key);
	}

	#limitedUntil(key: string): Temporal.Instant | undefined {
		const resetAt = this.#resets.get(key);
		if (resetAt === undefined || isAfter(resetAt, this.#now())) return resetAt;
		this.#resets.delete(key);
		return undefined;
	}
}

function parseInteger(value: string | undefined): number | undefined {
	return value !== undefined && integerPattern.test(value.trim()) ? Number(value.trim()) : undefined;
}

function parseEpochSeconds(value: string | undefined): Temporal.Instant | undefined {
	const seconds = parseInteger(value);
	return seconds === undefined ? undefined : Temporal.Instant.fromEpochMilliseconds(seconds * 1000);
}

function latest(instants: readonly Temporal.Instant[]): Temporal.Instant | undefined {
	return instants.reduce<Temporal.Instant | undefined>(
		(max, instant) => (max === undefined || isAfter(instant, max) ? instant : max),
		undefined,
	);
}

function isAfter(a: Temporal.Instant, b: Temporal.Instant): boolean {
	return Temporal.Instant.compare(a, b) > 0;
}
