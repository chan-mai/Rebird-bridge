<script setup lang="ts">
import type { SubscriptionDetail } from '@rebird/contracts';

withDefaults(defineProps<{ label?: string }>(), { label: 'Twitterアカウント' });
const emit = defineEmits<{ added: [detail: SubscriptionDetail] }>();

const screenName = ref('');
const { running, error, run } = useAsyncAction<'add'>();

async function add() {
	const detail = await run('add', () => $fetch('/api/subscriptions', { method: 'POST', body: { screenName: screenName.value } }));
	if (detail === undefined) return;
	screenName.value = '';
	emit('added', detail);
}
</script>

<template>
	<form class="space-y-3" @submit.prevent="add">
		<label for="screen-name" class="field-label">{{ label }}</label>
		<div class="flex gap-2">
			<div class="relative min-w-0 flex-1">
				<span class="pointer-events-none absolute inset-y-0 left-3.5 flex items-center text-sm text-ink-subtle" aria-hidden="true">@</span>
				<input
					id="screen-name"
					v-model="screenName"
					type="text"
					class="field-input pl-8"
					placeholder="ユーザー名"
					autocomplete="off"
					spellcheck="false"
					required
				/>
			</div>
			<button
				type="submit"
				class="button button-primary shrink-0 disabled:bg-primary disabled:text-on-primary disabled:opacity-40"
				:disabled="running !== null || screenName.trim() === ''"
			>
				購読する
			</button>
		</div>
		<slot />
		<ErrorNotice v-if="error" :message="error" />
	</form>
</template>
