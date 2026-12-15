export function createClock(initial = '2026-12-14T12:00:00Z') {
	let current = Temporal.Instant.from(initial);
	return {
		now: () => current,
		advance: (duration: Temporal.DurationLike) => {
			current = current.add(duration);
		},
	};
}
