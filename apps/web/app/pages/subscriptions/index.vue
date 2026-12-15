<script setup lang="ts">
const { data, error, status, refresh } = useSubscriptionList();

const unfollowed = computed(() => data.value?.subscriptions.filter(subscription => !subscription.following) ?? []);
const followed = computed(() => data.value?.subscriptions.filter(subscription => subscription.following) ?? []);
const copiedId = ref<string | null>(null);

const content = useTemplateRef<HTMLElement>('content');
useEntranceAnimation(content, () => data.value !== undefined);

async function copyHandle(id: string, handle: string) {
	await navigator.clipboard.writeText(handle);
	copiedId.value = id;
	setTimeout(() => {
		if (copiedId.value === id) copiedId.value = null;
	}, 1500);
}
</script>

<template>
	<div class="space-y-10">
		<PageHeader title="購読" />

		<div class="rounded-2xl bg-surface-muted p-6">
			<SubscriptionAddForm label="Twitterアカウントを購読" @added="detail => navigateTo(`/subscriptions/${encodeURIComponent(detail.id)}`)">
				<p v-if="data" class="text-xs leading-relaxed text-ink-muted">
					購読したアカウントは、Fediverseから<span class="font-mono font-bold text-ink">@ユーザー名@{{ data.handleHost }}</span
					>としてフォローできます。
				</p>
			</SubscriptionAddForm>
		</div>

		<ErrorNotice v-if="error" :message="describeApiError(error)" retryable @retry="refresh()" />
		<LoadingState v-else-if="status === 'pending' && !data" />
		<EmptyState v-else-if="data?.subscriptions.length === 0" message="購読はありません" />
		<div v-else-if="data" ref="content" class="space-y-10">
			<section v-if="unfollowed.length > 0" data-entrance class="space-y-4">
				<div class="space-y-1">
					<h2 class="text-base font-bold text-ink">
						まだフォローしていないアカウント<span class="ml-2 font-normal text-ink-muted">{{ unfollowed.length }}</span>
					</h2>
					<p class="text-sm text-ink-muted">ハンドルをコピーして、Fediverseの検索からフォローしてください。</p>
				</div>
				<ul class="space-y-3">
					<li
						v-for="subscription in unfollowed"
						:key="subscription.id"
						class="flex items-center gap-4 rounded-2xl bg-surface-muted py-3 pr-4 pl-3"
					>
						<NuxtLink
							:to="`/subscriptions/${encodeURIComponent(subscription.id)}`"
							class="flex min-w-0 flex-1 items-center gap-3 rounded-xl focus-visible:outline-2 focus-visible:outline-brand"
						>
							<TwitterAvatar :url="subscription.twitter.avatarUrl" :name="subscription.twitter.screenName" />
							<div class="min-w-0">
								<p class="truncate text-sm font-bold text-ink">@{{ subscription.twitter.screenName }}</p>
								<p class="mt-0.5 text-xs text-ink-muted">Twitter</p>
							</div>
						</NuxtLink>
						<button
							type="button"
							class="button button-surface shrink-0"
							@click="copyHandle(subscription.id, subscription.proxyActor.handle)"
						>
							<Icon :name="copiedId === subscription.id ? 'lucide:check' : 'lucide:copy'" class="size-4" aria-hidden="true" />
							コピー
						</button>
					</li>
				</ul>
			</section>

			<section v-if="followed.length > 0" data-entrance class="space-y-4">
				<h2 class="text-base font-bold text-ink">フォロー中<span class="ml-2 font-normal text-ink-muted">{{ followed.length }}</span></h2>
				<ul class="grid gap-3 sm:grid-cols-2">
					<li v-for="subscription in followed" :key="subscription.id">
						<NuxtLink
							:to="`/subscriptions/${encodeURIComponent(subscription.id)}`"
							class="flex items-center gap-3 rounded-2xl bg-surface-muted py-3 pr-4 pl-3 transition-colors hover:bg-line focus-visible:outline-2 focus-visible:outline-brand"
						>
							<TwitterAvatar :url="subscription.twitter.avatarUrl" :name="subscription.twitter.screenName" />
							<p class="min-w-0 flex-1 truncate text-sm font-bold text-ink">@{{ subscription.twitter.screenName }}</p>
							<Icon name="lucide:chevron-right" class="size-4 shrink-0 text-ink-subtle" aria-hidden="true" />
						</NuxtLink>
					</li>
				</ul>
			</section>
		</div>
	</div>
</template>
