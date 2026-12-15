<script setup lang="ts">
const fediverse = useFediverseAccount();
const twitter = useTwitterAccount();
const subscriptions = useSubscriptionList();
const recoveryPhrase = useRecoveryPhraseStatus();

type StepState = 'done' | 'current' | 'locked';
type Step = { key: 'fediverse' | 'twitter' | 'subscriptions'; title: string; state: StepState; summary: string | null; manage: string };

const steps = computed<Step[]>(() => {
	const fediverseAccount = fediverse.data.value?.account ?? null;
	const twitterAccount = twitter.data.value?.account ?? null;
	const subscriptionCount = subscriptions.data.value?.subscriptions.length ?? 0;
	const fediverseDone = fediverseAccount?.status === 'verified';
	const twitterDone = twitterAccount?.status === 'active';
	const subscriptionsDone = subscriptionCount > 0;
	return [
		{
			key: 'fediverse',
			title: 'Fediverseアカウント',
			state: fediverseDone ? 'done' : 'current',
			summary: fediverseDone ? `${fediverseAccount.handle}で認証済み` : null,
			manage: '/connect/fedi',
		},
		{
			key: 'twitter',
			title: 'Twitterアカウント',
			state: twitterDone ? 'done' : fediverseDone ? 'current' : 'locked',
			summary: twitterDone ? `@${twitterAccount.screenName}で認証済み` : fediverseDone ? null : 'Fediverseアカウントの認証後に設定できます',
			manage: '/connect/twitter',
		},
		{
			key: 'subscriptions',
			title: '購読',
			state: subscriptionsDone ? 'done' : fediverseDone && twitterDone ? 'current' : 'locked',
			summary: subscriptionsDone
				? `${subscriptionCount}件のTwitterアカウントを購読中`
				: fediverseDone && twitterDone
					? null
					: 'Twitterアカウントの連携後に設定できます',
			manage: '/subscriptions',
		},
	];
});

const completed = computed(() => steps.value.filter(step => step.state === 'done').length);
const loaded = computed(
	() => fediverse.data.value !== undefined && twitter.data.value !== undefined && subscriptions.data.value !== undefined,
);
const loadError = computed(() => fediverse.error.value ?? twitter.error.value ?? subscriptions.error.value ?? null);

function retry() {
	void fediverse.refresh();
	void twitter.refresh();
	void subscriptions.refresh();
}

async function onSubscribed(id: string) {
	await subscriptions.refresh();
	await navigateTo(`/subscriptions/${encodeURIComponent(id)}`);
}

const list = useTemplateRef<HTMLElement>('list');
useEntranceAnimation(list, () => loaded.value);
</script>

<template>
	<div class="space-y-10">
		<PageHeader title="ブリッジを設定する" :description="loaded ? `${steps.length}ステップ中${completed}ステップ完了` : undefined" />

		<div
			v-if="recoveryPhrase.data.value === false"
			role="status"
			class="flex items-center justify-between gap-4 rounded-2xl border border-warning-line bg-warning-soft px-4 py-3 text-sm text-warning"
		>
			<p class="flex items-center gap-2.5">
				<Icon name="lucide:triangle-alert" class="size-4 shrink-0" aria-hidden="true" />
				リカバリフレーズが未発行です
			</p>
			<NuxtLink to="/account" class="text-link shrink-0 text-warning">発行</NuxtLink>
		</div>

		<ErrorNotice v-if="loadError" :message="describeApiError(loadError)" retryable @retry="retry" />
		<LoadingState v-else-if="!loaded" />
		<ol v-else ref="list">
			<li v-for="(step, index) in steps" :key="step.key" data-entrance class="relative flex gap-5">
				<div class="flex flex-col items-center">
					<span
						class="flex size-8 shrink-0 items-center justify-center rounded-full text-sm font-bold"
						:class="{
							'bg-ink text-canvas': step.state === 'done',
							'bg-brand text-on-brand': step.state === 'current',
							'border-2 border-line-strong text-ink-subtle': step.state === 'locked',
						}"
					>
						<Icon v-if="step.state === 'done'" name="lucide:check" class="size-4" aria-hidden="true" />
						<template v-else>{{ index + 1 }}</template>
					</span>
					<span
						v-if="index < steps.length - 1"
						class="my-1 w-0.5 flex-1"
						:class="step.state === 'done' ? 'bg-ink' : 'bg-line'"
						aria-hidden="true"
					/>
				</div>

				<div class="min-w-0 flex-1" :class="index < steps.length - 1 ? 'pb-8' : ''">
					<div class="flex min-h-8 items-center justify-between gap-4">
						<h2 class="text-base font-bold" :class="step.state === 'locked' ? 'text-ink-muted' : 'text-ink'">{{ step.title }}</h2>
						<NuxtLink v-if="step.state === 'done'" :to="step.manage" class="text-link shrink-0">変更</NuxtLink>
					</div>
					<p v-if="step.summary" class="mt-1 truncate text-sm text-ink-muted">{{ step.summary }}</p>

					<div v-if="step.state === 'current'" class="panel mt-4">
						<div v-if="step.key === 'fediverse'" class="space-y-5">
							<p class="text-sm leading-relaxed text-ink-muted">
								ブリッジするFediverseアカウントを認証します。認証後はこの画面に戻ります。
							</p>
							<NuxtLink to="/connect/fedi" class="button button-primary button-large">
								{{ fediverse.data.value?.account ? '認証コードを入力する' : 'Fediverseアカウントを認証する' }}
							</NuxtLink>
						</div>
						<div v-else-if="step.key === 'twitter'" class="space-y-5">
							<p class="text-sm leading-relaxed text-ink-muted">投稿先のTwitterアカウントを認証します。認証後はこの画面に戻ります。</p>
							<NuxtLink to="/connect/twitter" class="button button-primary button-large">Twitterで認証する</NuxtLink>
						</div>
						<div v-else class="space-y-5">
							<p class="text-sm leading-relaxed text-ink-muted">
								Fediverseに転送するTwitterアカウントを追加します。追加後はProxy Actorを{{
									fediverse.data.value?.account?.handle
								}}からフォローしてください。
							</p>
							<SubscriptionAddForm @added="detail => onSubscribed(detail.id)" />
						</div>
					</div>
				</div>
			</li>
		</ol>
	</div>
</template>
