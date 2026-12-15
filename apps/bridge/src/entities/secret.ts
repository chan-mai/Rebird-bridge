import { createHash, randomInt, timingSafeEqual } from 'node:crypto';

// 紛らわしい文字を除いたCrockford Base32
const base32Alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function randomDigits(length: number): string {
	let digits = '';
	for (let i = 0; i < length; i++) {
		digits += String(randomInt(10));
	}
	return digits;
}

export function randomBase32(length: number): string {
	let text = '';
	for (let i = 0; i < length; i++) {
		text += base32Alphabet[randomInt(base32Alphabet.length)];
	}
	return text;
}

// ソルトなし, 短命または高エントロピー値専用
export function hashSecret(secret: string): string {
	return createHash('sha256').update(secret).digest('hex');
}

export function secretMatchesHash(secret: string, hash: string): boolean {
	const actual = Buffer.from(hashSecret(secret), 'hex');
	const expected = Buffer.from(hash, 'hex');
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}
