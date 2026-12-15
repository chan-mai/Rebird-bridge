export function useAsyncAction<TName extends string>() {
	const running = ref<TName | null>(null);
	const error = ref<string | null>(null);

	async function run<T>(
		name: TName,
		task: () => Promise<T>,
		describe: (cause: unknown) => string = describeApiError,
	): Promise<T | undefined> {
		running.value = name;
		error.value = null;
		try {
			return await task();
		} catch (cause) {
			error.value = describe(cause);
			return undefined;
		} finally {
			running.value = null;
		}
	}

	return { running: readonly(running), error: readonly(error), run };
}
