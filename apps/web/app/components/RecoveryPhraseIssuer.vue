<script setup lang="ts">
const props = defineProps<{ reissue: boolean }>();
const emit = defineEmits<{ issued: [] }>();

const phrase = ref<string | null>(null);
const saved = ref(false);
const { running, error, run } = useAsyncAction<'issue'>();
const confirmingReissue = ref(false);

async function issue() {
	const issued = await run('issue', issueRecoveryPhrase, describeAuthError);
	confirmingReissue.value = false;
	if (issued === undefined) return;
	phrase.value = issued;
	saved.value = false;
	emit('issued');
}
</script>

<template>
	<div class="space-y-4">
		<template v-if="phrase !== null">
			<p
				class="rounded-lg border border-brand-soft-line bg-brand-soft px-4 py-4 text-center font-mono text-lg tracking-wider break-all text-ink select-all"
			>
				{{ phrase }}
			</p>
			<p class="text-sm text-ink-muted">Passkeysを紛失した場合、このフレーズでサインインします。フレーズは再表示できません。</p>
			<label class="flex items-center gap-2.5 text-sm font-bold text-ink">
				<input v-model="saved" type="checkbox" class="size-4 border-none accent-brand-strong" />
				安全な場所に保存した
			</label>
			<slot name="saved" :saved="saved" />
		</template>
		<div v-else-if="props.reissue" class="flex items-center gap-4">
			<div class="min-w-0 flex-1">
				<p class="text-sm font-bold text-ink">リカバリフレーズ</p>
				<p class="mt-0.5 text-xs text-ink-muted">再発行すると、以前のフレーズは使用できなくなります。</p>
			</div>
			<button type="button" class="button button-surface shrink-0" :disabled="running !== null" @click="confirmingReissue = true">
				再発行する
			</button>
		</div>
		<button v-else type="button" class="button button-primary button-large" :disabled="running !== null" @click="issue">
			<Icon name="lucide:key-round" class="size-4" aria-hidden="true" />
			リカバリフレーズを発行
		</button>
		<ErrorNotice v-if="error" :message="error" />

		<ConfirmDialog
			:open="confirmingReissue"
			title="リカバリフレーズを再発行"
			confirm-label="再発行する"
			:pending="running === 'issue'"
			@close="confirmingReissue = false"
			@confirm="issue"
		>
			以前のリカバリフレーズは使用できなくなります。
		</ConfirmDialog>
	</div>
</template>
