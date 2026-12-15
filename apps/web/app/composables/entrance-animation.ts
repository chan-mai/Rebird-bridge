import gsap from 'gsap';

import type { ShallowRef } from 'vue';

export function useEntranceAnimation(container: Readonly<ShallowRef<HTMLElement | null>>, ready: () => boolean): void {
	let played = false;
	let context: gsap.Context | undefined;

	watch(
		[container, ready],
		([element, isReady]) => {
			if (played || element === null || !isReady) return;
			played = true;
			if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
			context = gsap.context(() => {
				gsap.from('[data-entrance]', { autoAlpha: 0, y: 8, duration: 0.4, stagger: 0.05, ease: 'power2.out', clearProps: 'all' });
			}, element);
		},
		{ immediate: true, flush: 'post' },
	);
	onScopeDispose(() => context?.revert());
}
