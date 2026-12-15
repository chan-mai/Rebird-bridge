<script setup lang="ts">
import { Dialog, DialogPanel, DialogTitle, TransitionChild, TransitionRoot } from '@headlessui/vue';

withDefaults(defineProps<{ open: boolean; title: string; confirmLabel: string; pending: boolean; tone?: 'danger' | 'primary' }>(), {
	tone: 'danger',
});
const emit = defineEmits<{ confirm: []; close: [] }>();
</script>

<template>
	<TransitionRoot :show="open" as="template">
		<Dialog class="relative z-50" @close="emit('close')">
			<TransitionChild
				as="template"
				enter="duration-200 ease-out"
				enter-from="opacity-0"
				enter-to="opacity-100"
				leave="duration-150 ease-in"
				leave-from="opacity-100"
				leave-to="opacity-0"
			>
				<div class="fixed inset-0 bg-ink/40 backdrop-blur-sm" aria-hidden="true" />
			</TransitionChild>
			<div class="fixed inset-0 flex items-center justify-center p-4">
				<TransitionChild
					as="template"
					enter="duration-200 ease-out"
					enter-from="opacity-0 scale-95"
					enter-to="opacity-100 scale-100"
					leave="duration-150 ease-in"
					leave-from="opacity-100 scale-100"
					leave-to="opacity-0 scale-95"
				>
					<DialogPanel class="w-full max-w-md rounded-2xl border border-line bg-surface p-6 shadow-xl">
						<DialogTitle class="text-lg font-bold text-ink">{{ title }}</DialogTitle>
						<div class="mt-2 text-sm text-ink-muted">
							<slot />
						</div>
						<div class="mt-6 flex justify-end gap-3">
							<button type="button" class="button button-secondary" :disabled="pending" @click="emit('close')">キャンセル</button>
							<button
								type="button"
								class="button"
								:class="tone === 'danger' ? 'button-danger' : 'button-primary'"
								:disabled="pending"
								@click="emit('confirm')"
							>
								{{ confirmLabel }}
							</button>
						</div>
					</DialogPanel>
				</TransitionChild>
			</div>
		</Dialog>
	</TransitionRoot>
</template>
