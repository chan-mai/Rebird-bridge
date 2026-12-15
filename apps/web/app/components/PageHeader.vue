<script setup lang="ts">
defineProps<{ title: string; eyebrow?: string; description?: string; back?: { to: string; label: string } }>();
</script>

<template>
	<header class="space-y-6">
		<NuxtLink
			v-if="back"
			:to="back.to"
			class="inline-flex items-center gap-1 rounded-md text-sm text-ink-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-brand"
		>
			<Icon name="lucide:arrow-left" class="size-4" aria-hidden="true" />
			{{ back.label }}
		</NuxtLink>
		<div class="flex justify-between gap-4" :class="$slots.leading ? 'items-center' : 'items-end'">
			<slot name="leading" />
			<div class="min-w-0 flex-1" :class="$slots.leading ? 'space-y-1' : 'space-y-3'">
				<p v-if="eyebrow" class="-mb-1 text-xs font-bold text-brand-strong">{{ eyebrow }}</p>
				<h1 class="text-[28px] leading-tight font-bold tracking-tight break-words text-ink sm:text-[32px]">{{ title }}</h1>
				<p v-if="description" class="text-sm text-ink-muted">{{ description }}</p>
			</div>
			<div v-if="$slots.actions" class="flex shrink-0 items-center gap-2">
				<slot name="actions" />
			</div>
		</div>
	</header>
</template>
