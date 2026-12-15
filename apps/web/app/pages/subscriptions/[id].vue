<script setup lang="ts">
const route = useRoute();
const id = computed(() => String(route.params.id));
const { data, error, status, refresh } = useFetch(() => `/api/subscriptions/${encodeURIComponent(id.value)}`, {
	key: `subscription:${id.value}`,
});
const { running, error: actionError, run } = useAsyncAction<'remove'>();
const confirmingRemove = ref(false);
const copied = ref(false);

const content = useTemplateRef<HTMLElement>('content');
useEntranceAnimation(content, () => data.value !== undefined);

async function remove() {
	const result = await run('remove', async () => {
		await $fetch(`/api/subscriptions/${encodeURIComponent(id.value)}`, { method: 'DELETE' });
		return true;
	});
	confirmingRemove.value = false;
	if (result === true) await navigateTo('/subscriptions');
}

async function copyHandle(handle: string) {
	await navigator.clipboard.writeText(handle);
	copied.value = true;
	setTimeout(() => {
		copied.value = false;
	}, 1500);
}
</script>

<template>
	<div class="space-y-10">
		<ErrorNotice v-if="error" :message="describeApiError(error)" retryable @retry="refresh()" />
		<LoadingState v-else-if="status === 'pending' && !data" />

		<template v-else-if="data">
			<PageHeader
				:title="`@${data.twitter.screenName}`"
				:description="`Twitter / ${(data.following ? followStateLabels.accepted : followStateLabels.none).label}`"
				:back="{ to: '/subscriptions', label: '購読' }"
			>
				<template #leading>
					<TwitterAvatar :url="data.twitter.avatarUrl" :name="data.twitter.screenName" size="lg" />
				</template>
				<template #actions>
					<a
						:href="`https://x.com/${encodeURIComponent(data.twitter.screenName)}`"
						target="_blank"
						rel="noopener noreferrer"
						class="button button-secondary"
					>
						Twitterで開く
						<Icon name="lucide:arrow-up-right" class="size-4" aria-hidden="true" />
					</a>
				</template>
			</PageHeader>

			<div ref="content" class="space-y-10">
				<section data-entrance class="space-y-4">
					<div class="space-y-1">
						<h2 class="text-base font-bold text-ink">Fediverseでのハンドル</h2>
						<p class="text-sm text-ink-muted">このアカウントの投稿を配送するProxy Actorです。</p>
					</div>
					<div class="flex items-center gap-4 rounded-2xl bg-surface-muted py-3 pr-3 pl-5">
						<span class="min-w-0 flex-1 truncate font-mono text-sm text-ink">{{ data.proxyActor.handle }}</span>
						<button type="button" class="button button-surface shrink-0" @click="copyHandle(data.proxyActor.handle)">
							<Icon :name="copied ? 'lucide:check' : 'lucide:copy'" class="size-4" aria-hidden="true" />
							コピー
						</button>
					</div>
				</section>

				<section data-entrance class="space-y-4">
					<h2 class="text-base font-bold text-ink">状態</h2>
					<dl class="grid gap-3 sm:grid-cols-3">
						<div class="space-y-1 rounded-2xl bg-surface-muted px-5 py-4">
							<dt class="text-xs text-ink-muted">フォロー</dt>
							<dd class="text-sm font-bold text-ink">{{ (data.following ? followStateLabels.accepted : followStateLabels.none).label }}</dd>
						</div>
						<div class="space-y-1 rounded-2xl bg-surface-muted px-5 py-4">
							<dt class="text-xs text-ink-muted">最終取得</dt>
							<dd class="text-sm font-bold text-ink">
								<time v-if="data.sync.lastPolledAt" :datetime="data.sync.lastPolledAt">{{
									formatMonthDayTime(data.sync.lastPolledAt)
								}}</time>
								<template v-else>-</template>
							</dd>
						</div>
						<div class="space-y-1 rounded-2xl bg-surface-muted px-5 py-4">
							<dt class="text-xs text-ink-muted">購読開始</dt>
							<dd class="text-sm font-bold text-ink">
								<time :datetime="data.createdAt">{{ formatDate(toLocalDate(data.createdAt)) }}</time>
							</dd>
						</div>
						<div v-if="data.sync.lastError" class="space-y-1 rounded-2xl bg-surface-muted px-5 py-4 sm:col-span-3">
							<dt class="text-xs text-ink-muted">エラー</dt>
							<dd class="text-sm break-words text-danger">{{ data.sync.lastError }}</dd>
						</div>
					</dl>
				</section>

				<section data-entrance class="space-y-4">
					<h2 class="text-base font-bold text-ink">最近の投稿</h2>
					<EmptyState v-if="data.recentPosts.length === 0" message="投稿はありません" />
					<ul v-else class="space-y-3">
						<li v-for="post in data.recentPosts" :key="post.id" class="space-y-1 rounded-2xl bg-surface-muted px-5 py-4">
							<div class="flex items-center justify-between gap-4">
								<time :datetime="post.publishedAt" class="text-xs text-ink-subtle">{{ formatDateTime(post.publishedAt) }}</time>
								<StatusBadge v-bind="mirroredPostStatusLabels[post.status]" />
							</div>
							<p class="text-sm leading-relaxed break-words whitespace-pre-wrap text-ink">{{ post.text }}</p>
						</li>
					</ul>
				</section>

				<section data-entrance class="space-y-4">
					<h2 class="text-base font-bold text-ink">購読の解除</h2>
					<div class="flex items-center gap-4 rounded-2xl bg-surface-muted py-3 pr-3 pl-5">
						<p class="min-w-0 flex-1 text-sm text-ink">解除すると、このアカウントの新しい投稿は配送されなくなります。</p>
						<button type="button" class="button button-surface shrink-0" :disabled="running !== null" @click="confirmingRemove = true">
							購読を解除
						</button>
					</div>
				</section>
			</div>
		</template>

		<ErrorNotice v-if="actionError" :message="actionError" />

		<ConfirmDialog
			:open="confirmingRemove"
			title="購読を解除"
			confirm-label="解除"
			:pending="running === 'remove'"
			@close="confirmingRemove = false"
			@confirm="remove"
		>
			Proxy Actorへのフォローも解除されます。
		</ConfirmDialog>
	</div>
</template>
