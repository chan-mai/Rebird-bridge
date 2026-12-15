<script setup lang="ts">
import type { FediverseAccountResponse } from '@rebird/contracts';

const { data, refresh } = useFediverseAccount();
const account = computed(() => data.value?.account ?? null);
const now = useNow();
const { running, error, run } = useAsyncAction<'link' | 'verify' | 'resend' | 'change'>();

const handle = ref('');
const code = ref('');

const phases = ['アカウントを入力', '認証コードを入力'] as const;
const currentPhase = computed(() => (account.value === null ? 0 : 1));

const resendWait = computed(() => {
	const verification = account.value?.verification;
	if (!verification) return 0;
	const remaining = Temporal.Instant.from(verification.resendAvailableAt).since(now.value).total('seconds');
	return Math.max(0, Math.ceil(remaining));
});

async function update(name: 'link' | 'verify' | 'resend', request: () => Promise<FediverseAccountResponse>) {
	const response = await run(name, request);
	if (response !== undefined) data.value = response;
	return response;
}

async function link() {
	const response = await update('link', () => $fetch('/api/fediverse-account', { method: 'PUT', body: { handle: handle.value } }));
	if (response !== undefined) code.value = '';
}

async function verify() {
	const response = await update('verify', () => $fetch('/api/fediverse-account/verify', { method: 'POST', body: { code: code.value } }));
	if (response === undefined) return;
	code.value = '';
	await navigateTo('/');
}

const resend = () => update('resend', () => $fetch('/api/fediverse-account/resend', { method: 'POST' }));

async function change() {
	const previous = account.value?.handle ?? '';
	const result = await run('change', async () => {
		await $fetch('/api/fediverse-account', { method: 'DELETE' });
		return true;
	});
	if (result !== true) return;
	handle.value = previous;
	code.value = '';
	await refresh();
}
</script>

<template>
	<div class="space-y-8">
		<StepProgress :labels="phases" :current="currentPhase" />

		<form v-if="account === null" class="space-y-6" @submit.prevent="link">
			<div class="space-y-2">
				<label for="fediverse-handle" class="field-label">アカウント</label>
				<input
					id="fediverse-handle"
					v-model="handle"
					type="text"
					class="field-input h-12"
					placeholder="@user@example.com"
					autocomplete="off"
					spellcheck="false"
					aria-describedby="fediverse-handle-hint"
					required
				/>
				<p id="fediverse-handle-hint" class="text-xs text-ink-muted">
					Bridgeのアカウントから、認証コードがダイレクトメッセージで届きます。
				</p>
			</div>
			<button type="submit" class="button button-primary button-large" :disabled="running !== null || handle.trim() === ''">
				認証コードを送信
			</button>
		</form>

		<form v-else-if="account.status === 'pending_verification'" class="space-y-6" @submit.prevent="verify">
			<div class="flex items-center justify-between gap-4 rounded-2xl bg-surface-muted py-3 pr-3 pl-5">
				<div class="min-w-0">
					<p class="text-xs text-ink-muted">コードの送信先</p>
					<p class="truncate text-sm font-bold text-ink">{{ account.handle }}</p>
				</div>
				<button type="button" class="button button-surface shrink-0" :disabled="running !== null" @click="change">変更</button>
			</div>
			<div class="space-y-2">
				<label for="verification-code" class="field-label">認証コード</label>
				<input
					id="verification-code"
					v-model="code"
					type="text"
					inputmode="numeric"
					class="field-input h-12"
					placeholder="届いたコードを入力"
					autocomplete="one-time-code"
					aria-describedby="verification-code-hint"
					required
				/>
				<p id="verification-code-hint" class="text-xs text-ink-muted">Bridgeのアカウントからのダイレクトメッセージを確認してください。</p>
			</div>
			<div class="space-y-4">
				<button type="submit" class="button button-primary button-large" :disabled="running !== null || code.trim() === ''">
					認証する
				</button>
				<button
					type="button"
					class="text-link mx-auto block no-underline hover:underline disabled:text-ink-subtle disabled:no-underline"
					:disabled="running !== null || resendWait > 0"
					@click="resend"
				>
					{{ resendWait > 0 ? `コードを再送信 (${resendWait}秒)` : 'コードを再送信' }}
				</button>
			</div>
		</form>

		<ErrorNotice v-if="error" :message="error" />
	</div>
</template>
