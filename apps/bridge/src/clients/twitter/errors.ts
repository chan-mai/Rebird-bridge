export type TwitterClientErrorKind =
	| 'session_expired'
	// 想定と別のTwitterアカウントでログイン中
	| 'account_mismatch'
	// Twitterのエラー応答, 未反映確定
	| 'rejected'
	// ブラウザ起動失敗, 読み取り失敗
	| 'unavailable'
	// HTTP 429かエラーコード88, 未反映確定
	| 'rate_limited'
	| 'outcome_unknown'
	| 'api_changed';

export type TwitterClientErrorOptions = ErrorOptions & {
	// rate_limitedの解除予定時刻
	retryAt?: Temporal.Instant;
};

export class TwitterClientError extends Error {
	readonly kind: TwitterClientErrorKind;
	readonly retryAt: Temporal.Instant | undefined;

	constructor(kind: TwitterClientErrorKind, message: string, options?: TwitterClientErrorOptions) {
		super(message, options);
		this.name = 'TwitterClientError';
		this.kind = kind;
		this.retryAt = options?.retryAt;
	}
}
