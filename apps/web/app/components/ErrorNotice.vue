<script setup lang="ts">
defineProps<{ message: string; retryable?: boolean }>();
defineEmits<{ retry: [] }>();
</script>

<template>
	<div role="alert" class="flex items-center justify-between gap-4 rounded-2xl bg-danger-soft px-5 py-3 text-sm text-danger">
		<p class="flex min-w-0 items-center gap-2.5 break-words">
			<Icon name="lucide:circle-alert" class="size-4 shrink-0" aria-hidden="true" />
			{{ message }}
		</p>
		<button v-if="retryable" type="button" class="button button-surface shrink-0" @click="$emit('retry')">
			<Icon name="lucide:refresh-cw" class="size-4" aria-hidden="true" />
			再試行
		</button>
	</div>
</template>
