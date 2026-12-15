<script setup lang="ts">
import type { Tone } from '~/utils/labels';

defineProps<{ label: string; tone: Tone }>();

const toneClasses: Record<Tone, string> = {
	neutral: 'border-line-strong text-ink-muted',
	info: 'border-brand text-brand-strong',
	success: 'border-success text-success',
	warning: 'border-warning text-warning',
	danger: 'border-danger text-danger',
};
</script>

<template>
	<span
		class="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full border-2 border-solid bg-surface px-2.5 text-xs font-bold whitespace-nowrap"
		:class="toneClasses[tone]"
	>
		<span class="size-1.5 rounded-full bg-current" aria-hidden="true" />
		{{ label }}
	</span>
</template>
