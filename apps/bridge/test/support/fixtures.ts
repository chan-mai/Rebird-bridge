import { readFileSync } from 'node:fs';

export function readFixture(name: string): string {
	return readFileSync(new URL(`../fixtures/twitter/${name}`, import.meta.url), 'utf8');
}

export function readJsonFixture(name: string): unknown {
	return JSON.parse(readFixture(name));
}
