export type TwitterClientErrorKind =
	| 'session_expired'
	// 想定と別のTwitterアカウントでログイン中
	| 'account_mismatch'
	// Twitterのエラー応答, 未反映確定
	| 'rejected'
	// ブラウザ起動失敗, 読み取り失敗
	| 'unavailable'
	// HTTP 429かレート制限の残数0, 未送信か未反映確定
	| 'rate_limited'
	| 'outcome_unknown'
	| 'api_changed';

export class TwitterClientError extends Error {
	readonly kind: TwitterClientErrorKind;
	// rate_limited時の送信停止の解除時刻, 停止なしはundefined
	readonly resetAt: Temporal.Instant | undefined;

	constructor(kind: TwitterClientErrorKind, message: string, options?: ErrorOptions & { resetAt?: Temporal.Instant | undefined }) {
		super(message, options);
		this.name = 'TwitterClientError';
		this.kind = kind;
		this.resetAt = options?.resetAt;
	}
}

export function isRateLimited(error: unknown): error is TwitterClientError {
	return error instanceof TwitterClientError && error.kind === 'rate_limited';
}

// 同じAPIへの送信が現在も停止中のレート制限
export function isRateLimitActive(error: unknown, now: Temporal.Instant): boolean {
	return isRateLimited(error) && error.resetAt !== undefined && Temporal.Instant.compare(error.resetAt, now) > 0;
}
