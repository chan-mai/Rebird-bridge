<script setup lang="ts">
defineProps<{ labels: readonly string[]; current: number }>();
</script>

<template>
	<ol class="flex items-center gap-2 text-sm sm:gap-3">
		<li
			v-for="(label, index) in labels"
			:key="label"
			class="flex shrink-0 items-center gap-2"
			:aria-current="index === current ? 'step' : undefined"
		>
			<span v-if="index > 0" class="mr-1 h-px w-5 bg-line-strong sm:w-10" aria-hidden="true" />
			<span
				class="flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold"
				:class="{
					'bg-ink text-canvas': index < current,
					'bg-brand text-on-brand': index === current,
					'bg-surface-muted text-ink-subtle': index > current,
				}"
			>
				<Icon v-if="index < current" name="lucide:check" class="size-3.5" aria-hidden="true" />
				<template v-else>{{ index + 1 }}</template>
			</span>
			<span :class="index === current ? 'font-bold text-ink' : 'text-ink-muted'">{{ label }}</span>
		</li>
	</ol>
</template>
