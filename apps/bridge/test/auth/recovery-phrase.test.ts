import * as v from 'valibot';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { authBasePath, createAuth } from '../../src/auth/auth.ts';
import { issueRecoveryPhrase } from '../../src/entities/recovery-phrase.ts';
import { createClock } from '../support/clock.ts';
import { createTestRepositories, seedUser } from '../support/database.ts';

import type { Auth } from '../../src/auth/auth.ts';
import type { TestRepositories } from '../support/database.ts';

const webOrigin = 'http://localhost:3000';
const signInResponseSchema = v.object({ user: v.object({ id: v.string(), name: v.string() }) });
const issueResponseSchema = v.object({ phrase: v.string() });
const statusResponseSchema = v.object({ issued: v.boolean() });

describe('recovery phrase plugin', () => {
	let repositories: TestRepositories;
	let auth: Auth;

	beforeEach(() => {
		repositories = createTestRepositories();
		seedUser(repositories, 'user-1');
		auth = createAuth({
			db: repositories.db,
			config: { webOrigin, authSecret: 'test-secret-test-secret-test-secret-0123' },
			recoveryPhrases: repositories.recoveryPhrases,
			now: createClock().now,
		});
	});

	afterEach(() => repositories.close());

	const call = (method: 'GET' | 'POST', path: string, init: { body?: unknown; cookie?: string; origin?: string } = {}) =>
		auth.handler(
			new Request(`${webOrigin}${authBasePath}${path}`, {
				method,
				headers: {
					origin: init.origin ?? webOrigin,
					'x-forwarded-for': '192.0.2.1',
					...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
					...(init.cookie === undefined ? {} : { cookie: init.cookie }),
				},
				...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
			}),
		);

	const signIn = (phrase: string) => call('POST', '/recovery-phrase/sign-in', { body: { phrase } });

	const toCookieHeader = (response: Response) =>
		response.headers
			.getSetCookie()
			.map(cookie => cookie.split(';')[0])
			.join('; ');

	it('保存済みのフレーズで1回だけサインイン, セッションから発行した新しいフレーズで1回サインイン', async () => {
		const stored = issueRecoveryPhrase();
		repositories.recoveryPhrases.replace('user-1', stored.hash, Temporal.Instant.from('2026-12-14T12:00:00Z'));

		const signedIn = await signIn(stored.phrase.toLowerCase().replaceAll('-', ' '));
		expect(signedIn.status).toBe(200);
		expect(v.parse(signInResponseSchema, await signedIn.json()).user).toEqual({ id: 'user-1', name: 'user-1' });
		const cookie = toCookieHeader(signedIn);
		expect(cookie).toContain('session_token=');

		expect((await signIn(stored.phrase)).status).toBe(401);

		const status = await call('GET', '/recovery-phrase/status', { cookie });
		expect(v.parse(statusResponseSchema, await status.json())).toEqual({ issued: false });

		const issued = await call('POST', '/recovery-phrase/issue', { cookie });
		expect(issued.status).toBe(200);
		const { phrase } = v.parse(issueResponseSchema, await issued.json());
		expect(phrase).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
		expect(repositories.recoveryPhrases.exists('user-1')).toBe(true);

		expect((await signIn(phrase)).status).toBe(200);
		expect(repositories.recoveryPhrases.exists('user-1')).toBe(false);
	});

	it('未知のフレーズでのサインインを401で拒否', async () => {
		expect((await signIn('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF')).status).toBe(401);
	});

	it('セッションなしでフレーズ発行を401で拒否, フレーズを保存しない', async () => {
		expect((await call('POST', '/recovery-phrase/issue')).status).toBe(401);
		expect(repositories.recoveryPhrases.exists('user-1')).toBe(false);
	});
});
