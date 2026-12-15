import { passkeyClient } from '@better-auth/passkey/client';
import { apiPaths } from '@rebird/contracts';
import { createAuthClient } from 'better-auth/vue';
import * as v from 'valibot';

function createClient() {
	return createAuthClient({ baseURL: new URL(apiPaths.auth, window.location.origin).toString(), plugins: [passkeyClient()] });
}

let client: ReturnType<typeof createClient> | undefined;

export function useAuthClient() {
	client ??= createClient();
	return client;
}

const recoveryPhraseStatusSchema = v.object({ issued: v.boolean() });
const issuedRecoveryPhraseSchema = v.object({ phrase: v.string() });

export async function fetchRecoveryPhraseStatus(): Promise<boolean> {
	return v.parse(recoveryPhraseStatusSchema, await $fetch(`${apiPaths.auth}/recovery-phrase/status`)).issued;
}

export async function issueRecoveryPhrase(): Promise<string> {
	return v.parse(issuedRecoveryPhraseSchema, await $fetch(`${apiPaths.auth}/recovery-phrase/issue`, { method: 'POST' })).phrase;
}

export async function signInWithRecoveryPhrase(phrase: string): Promise<void> {
	await $fetch(`${apiPaths.auth}/recovery-phrase/sign-in`, { method: 'POST', body: { phrase } });
}
