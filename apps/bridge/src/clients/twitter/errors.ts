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

	constructor(kind: TwitterClientErrorKind, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'TwitterClientError';
		this.kind = kind;
	}
}

export function isRateLimited(error: unknown): error is TwitterClientError {
	return error instanceof TwitterClientError && error.kind === 'rate_limited';
}
