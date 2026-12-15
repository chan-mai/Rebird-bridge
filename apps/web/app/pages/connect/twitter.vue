<script setup lang="ts">
import { Tab, TabGroup, TabList, TabPanel, TabPanels } from '@headlessui/vue';

const loginMethods = ['ログイン画面', 'Cookie'] as const;
const fediverse = useFediverseAccount();
const { data, error, status, refresh } = useTwitterAccount();
const account = computed(() => data.value?.account ?? null);
const loginActive = computed(() => data.value?.login?.status === 'waiting' || data.value?.login?.status === 'verifying');
const fediverseVerified = computed(() => fediverse.data.value?.account?.status === 'verified');
const reauthenticating = ref(false);
const connecting = computed(
	() => data.value !== undefined && (account.value?.status !== 'active' || loginActive.value || reauthenticating.value),
);
const { running, error: actionError, run } = useAsyncAction<'login' | 'sign-out'>();
const confirmingSignOut = ref(false);

async function startLogin() {
	const response = await run('login', () => $fetch('/api/twitter-account/login', { method: 'POST' }));
	if (response === undefined) return;
	reauthenticating.value = true;
	data.value = response;
}

async function signOut() {
	const result = await run('sign-out', async () => {
		await $fetch('/api/twitter-account', { method: 'DELETE' });
		return true;
	});
	confirmingSignOut.value = false;
	if (result === true) await refresh();
}
</script>

<template>
	<div class="space-y-10">
		<PageHeader
			title="Twitterアカウント"
			:eyebrow="connecting ? 'ステップ2/3' : undefined"
			:description="connecting ? '投稿先のTwitterアカウントを認証します。' : undefined"
			:back="{ to: '/', label: 'ホーム' }"
		/>

		<ErrorNotice v-if="error" :message="describeApiError(error)" retryable @retry="refresh()" />
		<LoadingState v-else-if="(status === 'pending' && !data) || !fediverse.data.value" />

		<p v-else-if="!fediverseVerified" class="text-sm text-ink-muted">
			Fediverseアカウントの認証後に設定できます。<NuxtLink to="/connect/fedi" class="text-link">Fediverseアカウント</NuxtLink>
		</p>

		<template v-else-if="connecting">
			<div v-if="account?.status === 'expired'" class="rounded-2xl bg-surface-muted px-5 py-4">
				<p class="text-xs text-ink-muted">再認証が必要なアカウント</p>
				<p class="truncate text-sm font-bold text-ink">@{{ account.screenName }}</p>
				<p v-if="account.lastError" class="mt-1 text-xs break-words text-danger">{{ account.lastError }}</p>
			</div>
			<TabGroup as="div" class="space-y-6">
				<TabList class="grid grid-cols-2 gap-1 rounded-xl bg-surface-muted p-1">
					<Tab v-for="method in loginMethods" :key="method" v-slot="{ selected }" as="template">
						<button
							type="button"
							class="h-9 rounded-lg border-none text-center text-sm font-bold focus-visible:outline-2 focus-visible:outline-brand"
							:class="selected ? 'bg-surface text-ink' : 'bg-transparent text-ink-muted hover:text-ink'"
						>
							{{ method }}
						</button>
					</Tab>
				</TabList>
				<TabPanels>
					<TabPanel class="focus:outline-none"><TwitterLoginForm /></TabPanel>
					<TabPanel class="focus:outline-none"><TwitterSessionImportForm /></TabPanel>
				</TabPanels>
			</TabGroup>
		</template>

		<template v-else-if="account">
			<dl class="rounded-2xl bg-surface-muted">
				<div class="flex items-center justify-between gap-4 px-5 py-4">
					<dt class="text-sm text-ink-muted">アカウント</dt>
					<dd class="flex min-w-0 items-center gap-3">
						<span class="truncate text-sm font-bold text-ink">@{{ account.screenName }}</span>
						<StatusBadge v-bind="twitterAccountStatusLabels[account.status]" />
					</dd>
				</div>
			</dl>

			<section class="space-y-4">
				<h2 class="text-base font-bold text-ink">その他</h2>
				<div class="flex flex-col gap-0.5 overflow-hidden rounded-2xl">
					<div class="flex items-center gap-4 bg-surface-muted px-5 py-4">
						<div class="min-w-0 flex-1">
							<p class="text-sm font-bold text-ink">再認証</p>
							<p class="mt-0.5 text-xs text-ink-muted">ログイン画面またはCookieで認証し直します。</p>
						</div>
						<button type="button" class="button button-surface shrink-0" :disabled="running !== null" @click="startLogin">再認証</button>
					</div>
					<div class="flex items-center gap-4 bg-surface-muted px-5 py-4">
						<div class="min-w-0 flex-1">
							<p class="text-sm font-bold text-ink">ログアウト</p>
							<p class="mt-0.5 text-xs text-ink-muted">ブラウザのログイン情報が削除されます。</p>
						</div>
						<button type="button" class="button button-surface shrink-0" :disabled="running !== null" @click="confirmingSignOut = true">
							ログアウト
						</button>
					</div>
				</div>
			</section>
		</template>

		<ErrorNotice v-if="actionError" :message="actionError" />

		<ConfirmDialog
			:open="confirmingSignOut"
			title="Twitterアカウントからログアウト"
			confirm-label="ログアウト"
			:pending="running === 'sign-out'"
			@close="confirmingSignOut = false"
			@confirm="signOut"
		>
			ブラウザのログイン情報が削除されます。
		</ConfirmDialog>
	</div>
</template>
