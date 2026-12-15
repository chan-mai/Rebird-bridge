<script setup lang="ts">
const auth = useAuthClient();
const passkeys = useAsyncData('passkeys', async () => {
	const response = await auth.passkey.listUserPasskeys();
	if (response.error !== null) throw response.error;
	return response.data;
});
const recoveryPhrase = useRecoveryPhraseStatus();
const { running, error, run } = useAsyncAction<'add-passkey' | 'delete-passkey' | 'sign-out'>();
const deletingPasskey = ref<{ id: string; name: string } | null>(null);
const confirmingSignOut = ref(false);

const content = useTemplateRef<HTMLElement>('content');
useEntranceAnimation(content, () => passkeys.data.value !== undefined && recoveryPhrase.data.value !== undefined);

async function addPasskey() {
	const result = await run(
		'add-passkey',
		async () => {
			const response = await auth.passkey.addPasskey();
			if (response.error !== null) throw response.error;
			return response.data;
		},
		describeAuthError,
	);
	if (result !== undefined) await passkeys.refresh();
}

async function deletePasskey(id: string) {
	const result = await run(
		'delete-passkey',
		async () => {
			const response = await auth.passkey.deletePasskey({ id });
			if (response.error !== null) throw response.error;
			return true;
		},
		describeAuthError,
	);
	deletingPasskey.value = null;
	if (result === true) await passkeys.refresh();
}

async function signOut() {
	const result = await run(
		'sign-out',
		async () => {
			const response = await auth.signOut();
			if (response.error !== null) throw response.error;
			return true;
		},
		describeAuthError,
	);
	confirmingSignOut.value = false;
	if (result === true) await navigateTo('/sign-in');
}
</script>

<template>
	<div class="space-y-10">
		<PageHeader title="アカウント" />

		<div ref="content" class="space-y-10">
			<section data-entrance class="space-y-4">
				<div class="flex items-center justify-between gap-4">
					<div class="space-y-1">
						<h2 class="text-base font-bold text-ink">
							Passkeys<span v-if="passkeys.data.value" class="ml-2 font-normal text-ink-muted">{{ passkeys.data.value.length }}</span>
						</h2>
						<p class="text-sm text-ink-muted">サインインに使うPasskeysです。</p>
					</div>
					<button type="button" class="button button-primary shrink-0" :disabled="running !== null" @click="addPasskey">
						<Icon name="lucide:plus" class="size-4" aria-hidden="true" />
						Passkeysを追加
					</button>
				</div>
				<ErrorNotice v-if="passkeys.error.value" :message="describeAuthError(passkeys.error.value)" retryable @retry="passkeys.refresh()" />
				<ul v-else-if="passkeys.data.value" class="space-y-3">
					<li
						v-for="passkey in passkeys.data.value"
						:key="passkey.id"
						class="flex items-center gap-4 rounded-2xl bg-surface-muted py-3 pr-3 pl-4"
					>
						<span class="flex size-9 shrink-0 items-center justify-center rounded-full bg-surface text-ink-muted" aria-hidden="true">
							<Icon name="lucide:key-round" class="size-4" />
						</span>
						<div class="min-w-0 flex-1">
							<p class="truncate text-sm font-bold text-ink">{{ passkey.name ?? 'Passkeys' }}</p>
							<p class="mt-0.5 text-xs text-ink-muted">{{ formatDateTime(new Date(passkey.createdAt).toISOString()) }}に追加</p>
						</div>
						<button
							type="button"
							class="button button-surface shrink-0"
							:disabled="running !== null || passkeys.data.value.length <= 1"
							@click="deletingPasskey = { id: passkey.id, name: passkey.name ?? 'Passkeys' }"
						>
							削除
						</button>
					</li>
				</ul>
			</section>

			<section data-entrance class="space-y-4">
				<h2 class="text-base font-bold text-ink">その他</h2>
				<div class="flex flex-col gap-0.5 overflow-hidden rounded-2xl">
					<div v-if="recoveryPhrase.data.value !== undefined" class="bg-surface-muted px-5 py-4">
						<RecoveryPhraseIssuer :reissue="recoveryPhrase.data.value" @issued="recoveryPhrase.refresh()" />
					</div>
					<div class="flex items-center gap-4 bg-surface-muted px-5 py-4">
						<div class="min-w-0 flex-1">
							<p class="text-sm font-bold text-ink">サインアウト</p>
							<p class="mt-0.5 text-xs text-ink-muted">このブラウザからサインアウトします。</p>
						</div>
						<button type="button" class="button button-surface shrink-0" :disabled="running !== null" @click="confirmingSignOut = true">
							サインアウト
						</button>
					</div>
				</div>
			</section>
		</div>

		<ErrorNotice v-if="error" :message="error" />

		<ConfirmDialog
			:open="deletingPasskey !== null"
			title="Passkeysを削除"
			confirm-label="削除"
			:pending="running === 'delete-passkey'"
			@close="deletingPasskey = null"
			@confirm="deletingPasskey !== null && deletePasskey(deletingPasskey.id)"
		>
			{{ deletingPasskey?.name }}でサインインできなくなります。
		</ConfirmDialog>

		<ConfirmDialog
			:open="confirmingSignOut"
			title="サインアウト"
			confirm-label="サインアウト"
			tone="primary"
			:pending="running === 'sign-out'"
			@close="confirmingSignOut = false"
			@confirm="signOut"
		>
			このブラウザからサインアウトします。
		</ConfirmDialog>
	</div>
</template>
