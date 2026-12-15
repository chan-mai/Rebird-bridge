<script setup lang="ts">
defineProps<{ message: string }>();
</script>

<template>
	<p class="rounded-2xl border border-dashed border-line-strong px-6 py-12 text-center text-sm text-ink-muted">{{ message }}</p>
</template>
