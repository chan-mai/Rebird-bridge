<script setup lang="ts">
const props = withDefaults(defineProps<{ url: string | null; name: string; size?: 'md' | 'lg' }>(), { size: 'md' });

const failed = ref(false);
watch(
	() => props.url,
	() => {
		failed.value = false;
	},
);
const initial = computed(() => props.name.charAt(0).toUpperCase());
</script>

<template>
	<span
		class="flex shrink-0 items-center justify-center overflow-hidden rounded-full font-bold"
		:class="size === 'lg' ? 'size-16 bg-surface-muted text-2xl text-ink' : 'size-10 bg-surface text-sm text-ink-muted'"
		aria-hidden="true"
	>
		<img
			v-if="url !== null && !failed"
			:src="url"
			alt=""
			class="size-full object-cover"
			loading="lazy"
			referrerpolicy="no-referrer"
			@error="failed = true"
		/>
		<template v-else>{{ initial }}</template>
	</span>
</template>
