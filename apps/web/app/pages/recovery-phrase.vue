<script setup lang="ts">
definePageMeta({ layout: 'auth' });
</script>

<template>
	<section class="space-y-6">
		<PageHeader title="リカバリフレーズ" />
		<RecoveryPhraseIssuer :reissue="false">
			<template #saved="{ saved }">
				<NuxtLink
					to="/"
					class="button button-primary button-large"
					:class="saved ? '' : 'pointer-events-none opacity-50'"
					:aria-disabled="!saved"
					:tabindex="saved ? undefined : -1"
				>
					続ける
				</NuxtLink>
			</template>
		</RecoveryPhraseIssuer>
	</section>
</template>
