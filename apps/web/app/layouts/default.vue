<script setup lang="ts">
const navigation = [
	{ to: '/subscriptions', label: '購読' },
	{ to: '/activity', label: '履歴' },
	{ to: '/account', label: 'アカウント' },
];
const route = useRoute();
const isCurrent = (to: string) => route.path.startsWith(to);
</script>

<template>
	<div class="min-h-dvh">
		<header>
			<div class="mx-auto flex h-16 max-w-5xl items-center justify-between gap-4 px-4 sm:px-6">
				<NuxtLink to="/" class="rounded-md focus-visible:outline-2 focus-visible:outline-brand">
					<BrandMark />
				</NuxtLink>
				<nav class="flex items-center gap-4 text-sm sm:gap-6" aria-label="メイン">
					<NuxtLink
						v-for="item in navigation"
						:key="item.to"
						:to="item.to"
						class="rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-brand"
						:class="isCurrent(item.to) ? 'font-bold text-ink' : 'text-ink-muted hover:text-ink'"
						:aria-current="isCurrent(item.to) ? 'page' : undefined"
					>
						{{ item.label }}
					</NuxtLink>
				</nav>
			</div>
		</header>

		<main class="mx-auto max-w-xl px-4 py-12 sm:py-16">
			<slot />
		</main>
	</div>
</template>
