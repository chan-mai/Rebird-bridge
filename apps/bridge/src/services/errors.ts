export type ServiceErrorCode =
	| 'not_found'
	| 'conflict'
	| 'invalid_state'
	| 'verification_failed'
	| 'too_many_requests'
	| 'fediverse_lookup_failed'
	| 'twitter_unavailable'
	| 'twitter_session_invalid';

export class ServiceError extends Error {
	readonly code: ServiceErrorCode;

	constructor(code: ServiceErrorCode, message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'ServiceError';
		this.code = code;
	}
}

// DrizzleQueryErrorのcauseにドライバのエラー
export function isUniqueConstraintError(error: unknown): boolean {
	for (let current: unknown = error; current instanceof Error; current = current.cause) {
		if ('code' in current && current.code === 'SQLITE_CONSTRAINT_UNIQUE') return true;
	}
	return false;
}
