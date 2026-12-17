import { TwitterClientError } from './errors.ts';

// retry-afterとresetのない制限の待機時間, Xの制限枠15分
const defaultBackoff = Temporal.Duration.from({ minutes: 15 });
// 不正なresetによる長期停止防止
const maxBackoff = Temporal.Duration.from({ hours: 24 });
const limitHeaderPrefixes = ['x-rate-limit', 'x-user-limit-24hour', 'x-app-limit-24hour'] as const;
const graphqlPathPattern = /^\/i\/api\/graphql\/[^/]+\/([^/]+)$/;
const integerPattern = /^[0-9]{1,12}$/;
const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// RFC 9110のIMF-fixdate, rfc850-date, asctime-date
const imfFixdatePattern = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const rfc850DatePattern =
	/^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const asctimeDatePattern = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
// GraphQLのRate limit exceeded
const rateLimitedErrorCode = 88;

// ヘッダ名は小文字
export type ResponseHeaders = Readonly<Record<string, string>>;

// 制限中の再開時刻, 明示された時刻が経過済みの429はnull, 429以外で残数ありと解除済みの枠はundefined
export function readRateLimit(status: number, headers: ResponseHeaders, now: Temporal.Instant): Temporal.Instant | null | undefined {
	// retry-afterと残数0の枠の未来の時刻
	const exhausted: Temporal.Instant[] = [];
	const explicit: Temporal.Instant[] = [];
	// 残数0でreset欠落または解釈不能
	let resetUnknown = false;
	// retry-after: 0と解除済みの残数0の枠
	let elapsed = false;
	// resetの状態に関わらず残数0の枠あり
	let depleted = false;
	for (const prefix of limitHeaderPrefixes) {
		if (parseInteger(headers[`${prefix}-remaining`]) !== 0) continue;
		depleted = true;
		const reset = parseEpochSeconds(headers[`${prefix}-reset`]);
		if (reset === undefined) resetUnknown = true;
		else if (isAfter(reset, now)) exhausted.push(reset);
		else elapsed = true;
	}
	explicit.push(...exhausted);
	const retryAfter = parseRetryAfter(headers['retry-after'], now);
	if (retryAfter !== undefined && isAfter(retryAfter, now)) explicit.push(retryAfter);
	else if (retryAfter !== undefined) elapsed = true;
	// retry-afterなしの解除時刻不明の枠は既定の待機を他の枠と比較
	if (resetUnknown && retryAfter === undefined) explicit.push(now.add(defaultBackoff));
	const resetAt = latest(explicit);
	if (status === 429) {
		if (resetAt !== undefined) return capped(resetAt, now);
		// 残数0未確認のresetは代替のみ
		const windowReset = parseEpochSeconds(headers['x-rate-limit-reset']);
		if (windowReset !== undefined && isAfter(windowReset, now)) return capped(windowReset, now);
		// retry-after: 0は解除時刻不明の枠より優先
		return elapsed || windowReset !== undefined ? null : now.add(defaultBackoff);
	}
	// 残数0の枠は未来のretry-after含め採用, 経過済みのresetとretry-after: 0だけなら停止なし
	if (!depleted || resetAt === undefined) return undefined;
	return capped(resetAt, now);
}

// 秒数形式とHTTP日時3形式, その他は不正値としてundefined
function parseRetryAfter(value: string | undefined, now: Temporal.Instant): Temporal.Instant | undefined {
	if (value === undefined) return undefined;
	const seconds = parseInteger(value);
	if (seconds !== undefined) return now.add({ seconds });
	return parseHttpDate(value.trim(), now);
}

export function parseHttpDate(value: string, now: Temporal.Instant): Temporal.Instant | undefined {
	let fields: [day: string, month: string, year: number, hour: string, minute: string, second: string] | undefined;
	const imf = imfFixdatePattern.exec(value);
	const rfc850 = rfc850DatePattern.exec(value);
	const asctime = asctimeDatePattern.exec(value);
	if (imf !== null) {
		const [, day = '', month = '', year = '', hour = '', minute = '', second = ''] = imf;
		fields = [day, month, Number(year), hour, minute, second];
	} else if (rfc850 !== null) {
		const [, day = '', month = '', year = '', hour = '', minute = '', second = ''] = rfc850;
		fields = [day, month, twoDigitYear(Number(year), now), hour, minute, second];
	} else if (asctime !== null) {
		const [, month = '', day = '', hour = '', minute = '', second = '', year = ''] = asctime;
		fields = [day.trim(), month, Number(year), hour, minute, second];
	}
	if (fields === undefined) return undefined;
	const [day, month, year, hour, minute, second] = fields;
	const monthIndex = monthNames.indexOf(month);
	if (monthIndex < 0) return undefined;
	try {
		return Temporal.PlainDateTime.from(
			{ year, month: monthIndex + 1, day: Number(day), hour: Number(hour), minute: Number(minute), second: Number(second) },
			{ overflow: 'reject' },
		)
			.toZonedDateTime('UTC')
			.toInstant();
	} catch {
		return undefined;
	}
}

// RFC 9110, 50年超の未来は前の世紀
function twoDigitYear(year: number, now: Temporal.Instant): number {
	const currentYear = now.toZonedDateTimeISO('UTC').year;
	const candidate = Math.floor(currentYear / 100) * 100 + year;
	return candidate > currentYear + 50 ? candidate - 100 : candidate;
}

// GraphQL応答のerrorsにコード88あり, messageの有無は問わない
export function hasRateLimitedError(parsed: unknown): boolean {
	if (typeof parsed !== 'object' || parsed === null || !('errors' in parsed) || !Array.isArray(parsed.errors)) return false;
	return parsed.errors.some(
		(error: unknown) => typeof error === 'object' && error !== null && 'code' in error && error.code === rateLimitedErrorCode,
	);
}

// コード88ありでdataなし, 未反映確定
export function isRateLimitRejection(parsed: unknown): boolean {
	if (!hasRateLimitedError(parsed) || typeof parsed !== 'object' || parsed === null) return false;
	return !('data' in parsed) || parsed.data === null || parsed.data === undefined;
}

function capped(resetAt: Temporal.Instant, now: Temporal.Instant): Temporal.Instant {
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
	return new TwitterClientError('rate_limited', `Rate limit for ${endpoint} is exceeded${until}`, { ...options, resetAt });
}

// ページで受信した応答, rejectedByCodeは429以外のGraphQL応答の本文がコード88でdataなしか
export type ObservedResponse = {
	status: number;
	headers: ResponseHeaders;
	receivedAt: Temporal.Instant;
	rejectedByCode?: Promise<boolean>;
};

export type AccountRateLimits = {
	record: (url: string, status: number, headers: ResponseHeaders) => void;
	limitedUntil: (endpoint: string) => Temporal.Instant | undefined;
	// 429かコード88の当該応答のヘッダで制限を記録, 応答不明時は既定の待機時間, 戻り値は現在の解除時刻
	reject: (endpoint: string, response: ObservedResponse | undefined) => Temporal.Instant | undefined;
};

// アカウントとエンドポイントごとの制限状態, ブラウザ終了後も保持
export class TwitterRateLimits {
	readonly #now: () => Temporal.Instant;
	readonly #resets = new Map<string, Temporal.Instant>();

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
			reject: (endpoint, response) => this.#reject(key(endpoint), response),
		};
	}

	// 成功応答含め既存の解除時刻は短縮しない
	#record(key: string, status: number, headers: ResponseHeaders): void {
		const resetAt = readRateLimit(status, headers, this.#now());
		if (resetAt !== undefined && resetAt !== null) this.#extend(key, resetAt);
	}

	#reject(key: string, response: ObservedResponse | undefined): Temporal.Instant | undefined {
		const now = this.#now();
		if (response === undefined) return this.#limitedUntil(key) ?? this.#extend(key, now.add(defaultBackoff));
		// コード88のHTTP 200含め429として解釈
		const resetAt = readRateLimit(429, response.headers, response.receivedAt);
		if (resetAt !== null && resetAt !== undefined && isAfter(resetAt, now)) return this.#extend(key, resetAt);
		return this.#limitedUntil(key);
	}

	#extend(key: string, resetAt: Temporal.Instant): Temporal.Instant {
		const current = this.#resets.get(key);
		const next = current !== undefined && isAfter(current, resetAt) ? current : resetAt;
		this.#resets.set(key, next);
		return next;
	}

	// 再認証とプロファイル削除時
	forget(accountId: string): void {
		const prefix = `${accountId}\n`;
		for (const key of this.#resets.keys()) {
			if (key.startsWith(prefix)) this.#resets.delete(key);
		}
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
