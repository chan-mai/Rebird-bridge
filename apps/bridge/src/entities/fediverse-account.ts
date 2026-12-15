import { hashSecret, randomDigits, secretMatchesHash } from './secret.ts';

import type { fediverseAccounts } from '../db/schema.ts';

export type FediverseAccount = typeof fediverseAccounts.$inferSelect;

export const verificationCodeTtl = Temporal.Duration.from({ minutes: 15 });
export const verificationResendInterval = Temporal.Duration.from({ minutes: 1 });
export const maxVerificationAttempts = 5;
const verificationCodeLength = 8;

export type VerificationCode = { code: string; hash: string; expiresAt: Temporal.Instant };

export function issueVerificationCode(now: Temporal.Instant): VerificationCode {
	const code = randomDigits(verificationCodeLength);
	return { code, hash: hashSecret(code), expiresAt: now.add(verificationCodeTtl) };
}

export type VerificationResult = 'verified' | 'invalid' | 'expired' | 'too_many_attempts';

export function checkVerificationCode(account: FediverseAccount, input: string, now: Temporal.Instant): VerificationResult {
	if (account.verificationCodeHash === null || account.verificationExpiresAt === null) return 'expired';
	if (account.verificationAttempts >= maxVerificationAttempts) return 'too_many_attempts';
	if (Temporal.Instant.compare(account.verificationExpiresAt, now) <= 0) return 'expired';
	const code = input.replace(/[\s-]/g, '');
	return secretMatchesHash(code, account.verificationCodeHash) ? 'verified' : 'invalid';
}

// DM送信の連続実行防止
export function canResendVerification(account: FediverseAccount, now: Temporal.Instant): boolean {
	return (
		account.verificationSentAt === null || Temporal.Instant.compare(account.verificationSentAt.add(verificationResendInterval), now) <= 0
	);
}
