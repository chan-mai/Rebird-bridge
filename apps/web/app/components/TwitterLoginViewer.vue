<script setup lang="ts">
import { twitterLoginFrameSchema, twitterLoginKeySchema, twitterLoginStateSchema } from '@rebird/contracts';
import * as v from 'valibot';

import type { TwitterLoginFrame, TwitterLoginInput, TwitterLoginState } from '@rebird/contracts';

const emit = defineEmits<{ finished: [state: TwitterLoginState | null] }>();

const canvas = useTemplateRef<HTMLCanvasElement>('canvas');
const keyboard = useTemplateRef<HTMLTextAreaElement>('keyboard');
const state = ref<TwitterLoginState>({ status: 'waiting' });
const frameSize = shallowRef<Pick<TwitterLoginFrame, 'width' | 'height'> | null>(null);
const focused = ref(false);
const inputError = ref<string | null>(null);
const cancelling = ref(false);

const ready = computed(() => frameSize.value !== null && state.value.status === 'waiting');
const aspectRatio = computed(() => (frameSize.value === null ? '4 / 5' : `${frameSize.value.width} / ${frameSize.value.height}`));

const isKey = (key: string) => v.is(twitterLoginKeySchema, key);

// 入力順序維持用の直列送信
let inputQueue = Promise.resolve();
function send(input: TwitterLoginInput) {
	inputQueue = inputQueue
		.then(() => $fetch('/api/twitter-account/login/input', { method: 'POST', body: input }))
		.then(
			() => {
				inputError.value = null;
			},
			(cause: unknown) => {
				inputError.value = describeApiError(cause);
			},
		);
}

function toPagePoint(event: MouseEvent): { x: number; y: number } | null {
	const element = canvas.value;
	const size = frameSize.value;
	if (element === null || size === null) return null;
	const rect = element.getBoundingClientRect();
	const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);
	return {
		x: clamp(Math.round(((event.clientX - rect.left) / rect.width) * size.width), size.width),
		y: clamp(Math.round(((event.clientY - rect.top) / rect.height) * size.height), size.height),
	};
}

function focusKeyboard() {
	keyboard.value?.focus({ preventScroll: true });
}

function onClick(event: MouseEvent) {
	if (!ready.value) return;
	focusKeyboard();
	const point = toPagePoint(event);
	if (point !== null) send({ type: 'click', ...point });
}

let pendingScroll: { x: number; y: number; deltaY: number } | null = null;
function onWheel(event: WheelEvent) {
	if (!ready.value) return;
	const point = toPagePoint(event);
	if (point === null) return;
	if (pendingScroll === null) {
		pendingScroll = { ...point, deltaY: 0 };
		setTimeout(() => {
			if (pendingScroll === null) return;
			const deltaY = Math.min(Math.max(pendingScroll.deltaY, -5000), 5000);
			send({ type: 'scroll', x: pendingScroll.x, y: pendingScroll.y, deltaY });
			pendingScroll = null;
		}, 150);
	}
	pendingScroll.deltaY += event.deltaY;
}

let pendingText = '';
function flushText() {
	if (pendingText === '') return;
	send({ type: 'text', text: pendingText.slice(0, 1000) });
	pendingText = '';
}

function queueText(value: string) {
	if (value === '') return;
	if (pendingText === '') setTimeout(flushText, 100);
	pendingText += value;
}

// IME変換中の確定前文字列送信防止
let composing = false;

function takeKeyboardValue(): string {
	const element = keyboard.value;
	if (element === null) return '';
	const value = element.value;
	element.value = '';
	return value;
}

function onKeydown(event: KeyboardEvent) {
	if (composing || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
	if (!isKey(event.key)) return;
	event.preventDefault();
	flushText();
	send({ type: 'key', key: event.key });
}

function onInput() {
	if (!composing) queueText(takeKeyboardValue());
}

function onCompositionStart() {
	composing = true;
}

function onCompositionEnd() {
	composing = false;
	queueText(takeKeyboardValue());
}

function onPaste(event: ClipboardEvent) {
	const pasted = event.clipboardData?.getData('text/plain') ?? '';
	event.preventDefault();
	if (pasted === '') return;
	flushText();
	send({ type: 'text', text: pasted.slice(0, 1000) });
}

function drawFrame(frame: TwitterLoginFrame) {
	const image = new Image();
	image.addEventListener('load', () => {
		const element = canvas.value;
		const context = element?.getContext('2d');
		if (element === null || element === undefined || context === null || context === undefined) return;
		if (element.width !== image.naturalWidth || element.height !== image.naturalHeight) {
			element.width = image.naturalWidth;
			element.height = image.naturalHeight;
		}
		context.drawImage(image, 0, 0);
		const first = frameSize.value === null;
		frameSize.value = { width: frame.width, height: frame.height };
		if (first) void nextTick(focusKeyboard);
	});
	image.src = `data:image/jpeg;base64,${frame.data}`;
}

const parseEvent = <TSchema extends v.GenericSchema>(schema: TSchema, data: unknown) => {
	if (typeof data !== 'string') return undefined;
	try {
		const parsed = v.safeParse(schema, JSON.parse(data));
		return parsed.success ? parsed.output : undefined;
	} catch {
		return undefined;
	}
};

let source: EventSource | undefined;
let finished = false;
function finish(final: TwitterLoginState | null) {
	if (finished) return;
	finished = true;
	source?.close();
	emit('finished', final);
}

onMounted(() => {
	source = new EventSource('/api/twitter-account/login/events');
	source.addEventListener('frame', event => {
		const frame = parseEvent(twitterLoginFrameSchema, event.data);
		if (frame !== undefined) drawFrame(frame);
	});
	source.addEventListener('state', event => {
		const next = parseEvent(twitterLoginStateSchema, event.data);
		if (next === undefined) return;
		state.value = next;
		if (next.status !== 'waiting' && next.status !== 'verifying') finish(next);
	});
	source.addEventListener('error', () => {
		if (source?.readyState === EventSource.CLOSED) finish(null);
	});
});
onBeforeUnmount(() => source?.close());

async function cancel() {
	cancelling.value = true;
	try {
		await $fetch('/api/twitter-account/login', { method: 'DELETE' });
	} catch (cause) {
		inputError.value = describeApiError(cause);
	} finally {
		cancelling.value = false;
	}
}
</script>

<template>
	<div class="space-y-3">
		<div
			class="relative overflow-hidden rounded-2xl bg-surface-muted outline-offset-2 outline-brand"
			:class="{ 'outline-2': focused && ready }"
			:style="{ aspectRatio }"
		>
			<canvas
				ref="canvas"
				class="block size-full cursor-default select-none"
				:class="ready ? '' : 'opacity-0'"
				aria-label="ログイン画面"
				@mousedown.prevent
				@click="onClick"
				@wheel.prevent="onWheel"
			/>
			<textarea
				ref="keyboard"
				class="pointer-events-none absolute inset-x-0 bottom-0 h-px w-full resize-none border-none p-0 text-base opacity-0"
				aria-label="ログイン画面への入力"
				autocomplete="off"
				autocapitalize="off"
				spellcheck="false"
				:disabled="!ready"
				@focus="focused = true"
				@blur="focused = false"
				@keydown="onKeydown"
				@input="onInput"
				@compositionstart="onCompositionStart"
				@compositionend="onCompositionEnd"
				@paste="onPaste"
			/>
			<div
				v-if="!ready"
				role="status"
				class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-surface-muted text-sm text-ink-muted"
			>
				<Icon name="lucide:loader-circle" class="size-6 animate-spin text-brand-strong motion-reduce:animate-none" aria-hidden="true" />
				{{ state.status === 'verifying' ? 'アカウントを確認しています' : 'ログイン画面を読み込んでいます' }}
			</div>
		</div>

		<div class="flex items-start justify-between gap-4">
			<p class="flex items-start gap-2 text-xs text-ink-muted">
				<Icon name="lucide:lock" class="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
				入力した内容はこのBridgeのサーバを経由してXへ送信されます。
			</p>
			<button type="button" class="text-link shrink-0" :disabled="cancelling || state.status !== 'waiting'" @click="cancel">中止</button>
		</div>

		<ErrorNotice v-if="inputError" :message="inputError" />
	</div>
</template>
