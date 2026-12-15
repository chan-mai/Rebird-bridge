<script setup lang="ts">
definePageMeta({ layout: 'auth' });

const auth = useAuthClient();
const accountName = ref('');
const { running, error, run } = useAsyncAction<'sign-in' | 'sign-up'>();

async function signIn() {
	const result = await run(
		'sign-in',
		async () => {
			const response = await auth.signIn.passkey();
			if (response.error !== null) throw response.error;
			return response.data;
		},
		describeAuthError,
	);
	if (result !== undefined) await navigateTo('/');
}

async function signUp() {
	const name = accountName.value.trim();
	if (name === '') return;
	const result = await run(
		'sign-up',
		async () => {
			const response = await auth.passkey.addPasskey({ name, context: name, createSession: true });
			if (response.error !== null) throw response.error;
			return response.data;
		},
		describeAuthError,
	);
	if (result !== undefined) await navigateTo('/recovery-phrase');
}
</script>

<template>
	<div class="space-y-10">
		<section class="space-y-6">
			<h1 class="text-[28px] leading-tight font-bold tracking-tight text-ink">サインイン</h1>
			<button type="button" class="button button-primary button-large" :disabled="running !== null" @click="signIn">
				<Icon name="lucide:fingerprint" class="size-5" aria-hidden="true" />
				Passkeysでサインイン
			</button>
			<NuxtLink to="/recover" class="text-link block text-center">リカバリフレーズでサインイン</NuxtLink>
		</section>

		<form class="space-y-5 border-t border-line pt-10" @submit.prevent="signUp">
			<h2 class="text-base font-bold text-ink">アカウント作成</h2>
			<div class="space-y-2">
				<label for="account-name" class="field-label">アカウント名</label>
				<input id="account-name" v-model="accountName" type="text" class="field-input" maxlength="50" autocomplete="username" required />
			</div>
			<button type="submit" class="button button-secondary button-large" :disabled="running !== null || accountName.trim() === ''">
				Passkeysを作成
			</button>
		</form>

		<ErrorNotice v-if="error" :message="error" />
	</div>
</template>
