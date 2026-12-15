<script setup lang="ts">
import type { TwitterLoginState } from '@rebird/contracts';

const { data, refresh } = useTwitterAccount();
const loginActive = computed(() => data.value?.login?.status === 'waiting' || data.value?.login?.status === 'verifying');
const { running, error, run } = useAsyncAction<'login'>();
const loginResult = ref<TwitterLoginState | null>(null);

const failure = computed(() => {
	if (error.value !== null) return error.value;
	const result = loginResult.value;
	if (result?.status === 'failed') return `ログインに失敗しました: ${result.error}`;
	if (result?.status === 'cancelled') return 'ログインを中止しました';
	return null;
});

async function startLogin() {
	loginResult.value = null;
	const response = await run('login', () => $fetch('/api/twitter-account/login', { method: 'POST' }));
	if (response !== undefined) data.value = response;
}

async function onLoginFinished(state: TwitterLoginState | null) {
	loginResult.value = state ?? { status: 'failed', error: 'Bridgeとの接続が切れました' };
	await refresh();
	if (state?.status === 'completed') await navigateTo('/');
}

onMounted(() => {
	if (!loginActive.value) void startLogin();
});

// Cookie入力への切替時のログイン中止
onBeforeUnmount(() => {
	if (data.value?.login?.status !== 'waiting') return;
	void $fetch('/api/twitter-account/login', { method: 'DELETE' })
		.catch(() => undefined)
		.then(() => refresh());
});
</script>

<template>
	<div class="space-y-6">
		<TwitterLoginViewer v-if="loginActive" @finished="onLoginFinished" />
		<template v-else-if="failure !== null">
			<ErrorNotice :message="failure" />
			<button type="button" class="button button-primary button-large" :disabled="running !== null" @click="startLogin">
				もう一度試す
			</button>
		</template>
		<LoadingState v-else />
	</div>
</template>
