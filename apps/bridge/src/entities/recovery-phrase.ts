import { hashSecret, randomBase32 } from './secret.ts';

const groupCount = 6;
const groupLength = 4;

export type RecoveryPhrase = { phrase: string; hash: string };

// 120ビットのエントロピー
export function issueRecoveryPhrase(): RecoveryPhrase {
	const groups = Array.from({ length: groupCount }, () => randomBase32(groupLength));
	const phrase = groups.join('-');
	return { phrase, hash: hashSecret(normalizeRecoveryPhrase(phrase)) };
}

export function hashRecoveryPhrase(input: string): string {
	return hashSecret(normalizeRecoveryPhrase(input));
}

// Crockford Base32の読み替え規則
function normalizeRecoveryPhrase(input: string): string {
	return input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
}
