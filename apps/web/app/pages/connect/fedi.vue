<script setup lang="ts">
import { Switch, SwitchGroup, SwitchLabel } from '@headlessui/vue';

const { data, error, status, refresh } = useFediverseAccount();
const account = computed(() => data.value?.account ?? null);
const linking = computed(() => data.value !== undefined && account.value?.status !== 'verified');
const { running, error: actionError, run } = useAsyncAction<'forwarding' | 'unlink'>();
const confirmingUnlink = ref(false);
const awaitingApproval = computed(() => account.value?.forwardPosts === true && account.value.followState === 'requested');

// Accept受信の反映
watch(
	awaitingApproval,
	(awaiting, _, onCleanup) => {
		if (!awaiting) return;
		const timer = setInterval(() => void refresh(), 5000);
		onCleanup(() => clearInterval(timer));
	},
	{ immediate: true },
);

async function setForwarding(enabled: boolean) {
	const response = await run('forwarding', () => $fetch('/api/fediverse-account/forwarding', { method: 'PUT', body: { enabled } }));
	if (response !== undefined) data.value = response;
}

async function unlink() {
	const result = await run('unlink', async () => {
		await $fetch('/api/fediverse-account', { method: 'DELETE' });
		return true;
	});
	confirmingUnlink.value = false;
	if (result === true) await refresh();
}
</script>

<template>
	<div class="space-y-10">
		<PageHeader
			title="Fediverseアカウント"
			:eyebrow="linking ? 'ステップ1/3' : undefined"
			:description="linking ? 'ブリッジするFediverseアカウントを入力します。' : undefined"
			:back="{ to: '/', label: 'ホーム' }"
		/>

		<ErrorNotice v-if="error" :message="describeApiError(error)" retryable @retry="refresh()" />
		<LoadingState v-else-if="status === 'pending' && !data" />

		<FediverseLinkForm v-else-if="linking" />

		<template v-else-if="account">
			<dl class="flex flex-col gap-0.5 overflow-hidden rounded-2xl">
				<div class="flex items-center justify-between gap-4 bg-surface-muted px-5 py-4">
					<dt class="text-sm text-ink-muted">アカウント</dt>
					<dd class="flex min-w-0 items-center gap-3">
						<span class="truncate text-sm font-bold text-ink">{{ account.handle }}</span>
						<StatusBadge v-bind="fediverseAccountStatusLabels[account.status]" />
					</dd>
				</div>
				<SwitchGroup as="div" class="flex items-center justify-between gap-4 bg-surface-muted px-5 py-4">
					<SwitchLabel as="dt" class="text-sm text-ink-muted">Fediverseの投稿をTwitterへ転送</SwitchLabel>
					<dd>
						<Switch
							:model-value="account.forwardPosts"
							:disabled="running !== null"
							class="relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border-none p-0 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:opacity-50"
							:class="account.forwardPosts ? 'bg-brand' : 'bg-line-strong'"
							@update:model-value="setForwarding"
						>
							<span
								class="inline-block size-4 rounded-full bg-white transition-transform"
								:class="account.forwardPosts ? 'translate-x-6' : 'translate-x-1'"
							/>
						</Switch>
					</dd>
				</SwitchGroup>
				<div v-if="account.forwardPosts" class="flex items-center justify-between gap-4 bg-surface-muted px-5 py-4">
					<dt class="text-sm text-ink-muted">Bridgeからのフォロー</dt>
					<dd><StatusBadge v-bind="followStateLabels[account.followState]" /></dd>
				</div>
			</dl>

			<div v-if="awaitingApproval" role="status" class="flex gap-3 rounded-2xl bg-brand-soft px-5 py-4">
				<Icon name="lucide:user-plus" class="mt-0.5 size-5 shrink-0 text-brand-strong" aria-hidden="true" />
				<div class="space-y-1">
					<p class="text-sm font-bold text-ink">フォローリクエストを承認してください</p>
					<p class="text-sm text-ink-muted">Fediverseの通知から、Rebird Bridgeのフォローリクエストを承認すると転送が始まります。</p>
				</div>
			</div>

			<section class="space-y-4">
				<h2 class="text-base font-bold text-ink">その他</h2>
				<div class="flex items-center gap-4 rounded-2xl bg-surface-muted px-5 py-4">
					<div class="min-w-0 flex-1">
						<p class="text-sm font-bold text-ink">紐付けを解除</p>
						<p class="mt-0.5 text-xs text-ink-muted">Proxy Actorへのフォローも解除されます。</p>
					</div>
					<button type="button" class="button button-surface shrink-0" :disabled="running !== null" @click="confirmingUnlink = true">
						解除
					</button>
				</div>
			</section>
		</template>

		<ErrorNotice v-if="actionError" :message="actionError" />

		<ConfirmDialog
			:open="confirmingUnlink"
			title="Fediverseアカウントの紐付けを解除"
			confirm-label="解除"
			:pending="running === 'unlink'"
			@close="confirmingUnlink = false"
			@confirm="unlink"
		>
			Proxy Actorへのフォローも解除されます。
		</ConfirmDialog>
	</div>
</template>
