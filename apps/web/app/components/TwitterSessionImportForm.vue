<script setup lang="ts">
const { data } = useTwitterAccount();
const { running, error, run } = useAsyncAction<'import'>();
const cookie = ref('');

async function importSession() {
	const response = await run('import', () =>
		$fetch('/api/twitter-account/session', { method: 'POST', body: { cookie: cookie.value.trim() } }),
	);
	if (response === undefined) return;
	cookie.value = '';
	data.value = response;
	await navigateTo('/');
}
</script>

<template>
	<form class="space-y-6" @submit.prevent="importSession">
		<ol class="list-decimal space-y-1 pl-5 text-sm text-ink-muted">
			<li>ブラウザでx.comにログインする</li>
			<li>開発者ツールのネットワークタブでx.comへのリクエストを選ぶ</li>
			<li>リクエストヘッダのcookieの値をコピーする</li>
		</ol>
		<div class="space-y-2">
			<label for="twitter-cookie" class="field-label">Cookie</label>
			<textarea
				id="twitter-cookie"
				v-model="cookie"
				class="field-input h-32 resize-none py-2.5 font-mono text-xs break-all"
				placeholder="auth_token=…; ct0=…; twid=…"
				autocomplete="off"
				spellcheck="false"
				maxlength="8192"
				:readonly="running !== null"
				required
			/>
		</div>
		<ErrorNotice v-if="error" :message="error" />
		<button type="submit" class="button button-primary button-large" :disabled="running !== null || cookie.trim() === ''">
			<template v-if="running === 'import'">
				<Icon name="lucide:loader-circle" class="size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
				アカウントを確認しています
			</template>
			<template v-else>認証する</template>
		</button>
	</form>
</template>
