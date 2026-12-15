<script setup lang="ts">
definePageMeta({ layout: 'auth' });

const phrase = ref('');
const { running, error, run } = useAsyncAction<'recover'>();

async function recover() {
	const result = await run(
		'recover',
		async () => {
			await signInWithRecoveryPhrase(phrase.value);
			return true;
		},
		describeAuthError,
	);
	if (result === true) await navigateTo('/account');
}
</script>

<template>
	<form class="space-y-6" @submit.prevent="recover">
		<PageHeader title="リカバリフレーズでサインイン" :back="{ to: '/sign-in', label: 'サインイン' }" />
		<div class="space-y-2">
			<label for="recovery-phrase" class="field-label">リカバリフレーズ</label>
			<input
				id="recovery-phrase"
				v-model="phrase"
				type="text"
				class="field-input font-mono"
				placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
				autocomplete="off"
				spellcheck="false"
				required
			/>
		</div>
		<p class="text-sm leading-relaxed text-ink-muted">
			使用したフレーズは無効になります。サインイン後にPasskeysの追加とフレーズの再発行を行ってください。
		</p>
		<ErrorNotice v-if="error" :message="error" />
		<button type="submit" class="button button-primary button-large" :disabled="running !== null || phrase.trim() === ''">
			サインイン
		</button>
	</form>
</template>
