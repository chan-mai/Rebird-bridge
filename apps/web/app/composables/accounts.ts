export function useFediverseAccount() {
	return useFetch('/api/fediverse-account', { key: 'fediverse-account' });
}

export function useTwitterAccount() {
	return useFetch('/api/twitter-account', { key: 'twitter-account' });
}

export function useSubscriptionList() {
	return useFetch('/api/subscriptions', { key: 'subscriptions' });
}

export function useActivity() {
	return useFetch('/api/activity', { key: 'activity' });
}

export function useRecoveryPhraseStatus() {
	return useAsyncData('recovery-phrase-status', fetchRecoveryPhraseStatus);
}

// 残り時間表示用の現在時刻
export function useNow(intervalMs = 1000) {
	const now = shallowRef(Temporal.Now.instant());
	const timer = setInterval(() => {
		now.value = Temporal.Now.instant();
	}, intervalMs);
	onScopeDispose(() => clearInterval(timer));
	return readonly(now);
}
