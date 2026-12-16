<script setup lang="ts">
import type { TwitterAction } from '@rebird/contracts';

const { data, error, status, refresh } = useActivity();

type Filter = 'all' | TwitterAction['kind'];
const filters: { value: Filter; label: string }[] = [
	{ value: 'all', label: 'すべて' },
	{ value: 'post', label: twitterActionKindLabels.post },
	{ value: 'reply', label: twitterActionKindLabels.reply },
	{ value: 'edit', label: twitterActionKindLabels.edit },
	{ value: 'like', label: twitterActionKindLabels.like },
	{ value: 'repost', label: twitterActionKindLabels.repost },
];
const filter = ref<Filter>('all');

const kindIcons: Record<TwitterAction['kind'], string> = {
	post: 'lucide:pencil-line',
	reply: 'lucide:reply',
	like: 'lucide:heart',
	repost: 'lucide:repeat-2',
	edit: 'lucide:square-pen',
};

// APIは新しい順
const groups = computed(() => {
	const result: { date: Temporal.PlainDate; actions: TwitterAction[] }[] = [];
	for (const action of data.value?.actions ?? []) {
		if (filter.value !== 'all' && action.kind !== filter.value) continue;
		const date = toLocalDate(action.createdAt);
		const last = result.at(-1);
		if (last !== undefined && last.date.equals(date)) last.actions.push(action);
		else result.push({ date, actions: [action] });
	}
	return result;
});

const list = useTemplateRef<HTMLElement>('list');
useEntranceAnimation(list, () => data.value !== undefined);
</script>

<template>
	<div class="space-y-10">
		<PageHeader title="履歴">
			<template #actions>
				<button type="button" class="button button-secondary button-icon" :disabled="status === 'pending'" @click="refresh()">
					<Icon name="lucide:refresh-cw" class="size-4" aria-hidden="true" />
					<span class="sr-only">更新</span>
				</button>
			</template>
		</PageHeader>

		<ErrorNotice v-if="error" :message="describeApiError(error)" retryable @retry="refresh()" />
		<LoadingState v-else-if="status === 'pending' && !data" />
		<EmptyState v-else-if="data?.actions.length === 0" message="Twitterへの送信履歴はありません" />
		<div v-else-if="data" class="space-y-8">
			<div class="flex gap-1" role="group" aria-label="種類">
				<button
					v-for="item in filters"
					:key="item.value"
					type="button"
					class="h-8 rounded-lg border-none px-3 text-xs font-bold transition-colors focus-visible:outline-2 focus-visible:outline-brand"
					:class="filter === item.value ? 'bg-surface-muted text-ink' : 'bg-transparent text-ink-muted hover:text-ink'"
					:aria-pressed="filter === item.value"
					@click="filter = item.value"
				>
					{{ item.label }}
				</button>
			</div>

			<EmptyState v-if="groups.length === 0" message="該当する履歴はありません" />
			<div v-else ref="list" class="space-y-8">
				<section v-for="group in groups" :key="group.date.toString()" class="space-y-3">
					<h2 class="text-sm font-bold text-ink">
						<time :datetime="group.date.toString()">{{ formatDate(group.date) }}</time>
					</h2>
					<ul class="space-y-3">
						<li
							v-for="action in group.actions"
							:key="action.id"
							data-entrance
							class="flex gap-3 rounded-2xl bg-surface-muted py-3 pr-4 pl-3"
						>
							<span class="flex size-8 shrink-0 items-center justify-center rounded-full bg-surface text-ink-muted" aria-hidden="true">
								<Icon :name="kindIcons[action.kind]" class="size-4" />
							</span>
							<div class="min-w-0 flex-1 space-y-1 pt-1.5">
								<div class="flex items-center justify-between gap-4">
									<p class="text-xs text-ink-subtle">
										<span class="mr-2 font-bold text-ink-muted">{{ twitterActionKindLabels[action.kind] }}</span>
										<time :datetime="action.createdAt">{{ formatTime(action.createdAt) }}</time>
									</p>
									<StatusBadge v-bind="twitterActionStatusLabels[action.status]" />
								</div>
								<p v-if="action.text" class="text-sm leading-relaxed break-words whitespace-pre-wrap text-ink">{{ action.text }}</p>
								<p v-if="action.error" class="text-sm break-words text-danger">{{ action.error }}</p>
							</div>
						</li>
					</ul>
				</section>
			</div>
		</div>
	</div>
</template>
