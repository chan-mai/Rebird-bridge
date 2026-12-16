import { rateLimitHeaderNames } from './rate-limit.ts';

import type { RateLimitHeaders } from './rate-limit.ts';
import type { Page } from 'playwright';

export type GraphQLRequest = {
	queryId: string;
	operationName: string;
	operationType: 'query' | 'mutation';
	metadata: {
		featureSwitches: string[];
		fieldToggles: string[];
	};
};

// ページ内fetchの要求, 本文はBase64のバイナリかJSON
export type PageRequest = {
	url: string;
	method: 'GET' | 'POST';
	headers: Record<string, string>;
	body: { type: 'binary'; field: string; base64: string } | { type: 'json'; value: unknown } | null;
};

// headersはCORSで公開されたレート制限ヘッダのみ
export type PageResponse = { status: number; body: string; headers?: RateLimitHeaders };

const chunkGlobalName = 'webpackChunk_twitter_responsive_web';
const bridgeName = '__rebirdTwitterWebApp';

export class TwitterWebAppClient {
	readonly #page: Page;

	constructor(page: Page) {
		this.#page = page;
	}

	async install(): Promise<void> {
		await this.#page.addInitScript(webAppHookScript());
	}

	// APIクライアント初回使用まで待機
	async waitReady(): Promise<void> {
		await this.#call('ready', []);
	}

	graphQLFullResponse(operation: GraphQLRequest, variables: Record<string, unknown>): Promise<unknown> {
		return this.#call('graphQLFullResponse', [operation, variables]);
	}

	// Webアプリと同じCookieでの送信
	fetch(request: PageRequest): Promise<PageResponse> {
		return this.#page.evaluate(
			async ([{ url, method, headers, body }, headerNames]) => {
				let payload: FormData | string | undefined;
				const requestHeaders = new Headers(headers);
				if (body?.type === 'binary') {
					const bytes = Uint8Array.from(atob(body.base64), char => char.charCodeAt(0));
					const form = new FormData();
					form.append(body.field, new Blob([bytes]));
					payload = form;
				} else if (body?.type === 'json') {
					requestHeaders.set('content-type', 'application/json');
					payload = JSON.stringify(body.value);
				}
				const response = await fetch(url, { method, headers: requestHeaders, body: payload, credentials: 'include' });
				const exposed: Record<string, string> = {};
				for (const name of headerNames) {
					const value = response.headers.get(name);
					if (value !== null) exposed[name] = value;
				}
				return { status: response.status, body: await response.text(), headers: exposed };
			},
			[request, rateLimitHeaderNames] as const,
		);
	}

	#call(method: 'ready' | 'graphQLFullResponse', args: unknown[]): Promise<unknown> {
		return this.#page.evaluate(
			async ([name, key, values]) => {
				const bridge: unknown = Reflect.get(globalThis, name);
				if (typeof bridge !== 'object' || bridge === null) throw new Error('X web app hook is not installed');
				const target: unknown = Reflect.get(bridge, key);
				if (typeof target !== 'function') throw new Error(`X web app hook has no ${key}`);
				const result: unknown = await Reflect.apply(target, bridge, values);
				return result;
			},
			[bridgeName, method, args] as const,
		);
	}
}

export function webAppHookScript(): string {
	return `(${installWebAppHook.toString()})(globalThis, ${JSON.stringify(chunkGlobalName)}, ${JSON.stringify(bridgeName)});`;
}

// ページ内で実行, 外部スコープ参照不可
export function installWebAppHook(scope: object, chunkGlobal: string, bridge: string): void {
	if (Object.hasOwn(scope, bridge)) return;
	const clientMethods = ['dispatch', 'get', 'post', 'delete'];
	const inspectedPrototypes = new WeakSet<object>();
	const wrappedFactories = new WeakSet<object>();
	const hookedArrays = new WeakSet<object>();
	let client: object | undefined;
	let resolveClient: (value: object) => void = () => undefined;
	const clientReady = new Promise<object>(resolve => {
		resolveClient = resolve;
	});

	const capture = (instance: unknown): void => {
		if (client !== undefined || typeof instance !== 'object' || instance === null) return;
		client = instance;
		resolveClient(instance);
	};

	// require.d非変更, プロトタイプのみ置換
	const inspectExports = (exports: unknown): void => {
		if (client !== undefined || exports === null || (typeof exports !== 'object' && typeof exports !== 'function')) return;
		for (const key of Object.getOwnPropertyNames(exports)) {
			let value: unknown;
			try {
				value = Reflect.get(exports, key);
			} catch {
				// 循環参照による初期化前アクセス
				continue;
			}
			if (typeof value !== 'function') continue;
			const prototype: unknown = Reflect.get(value, 'prototype');
			if (typeof prototype !== 'object' || prototype === null || inspectedPrototypes.has(prototype)) continue;
			inspectedPrototypes.add(prototype);
			if (!clientMethods.every(name => typeof Reflect.get(prototype, name) === 'function')) continue;
			for (const name of clientMethods) {
				const original: unknown = Reflect.get(prototype, name);
				if (typeof original !== 'function') continue;
				Object.defineProperty(prototype, name, {
					configurable: true,
					writable: true,
					value: function (this: unknown, ...args: unknown[]): unknown {
						capture(this);
						return Reflect.apply(original, this, args);
					},
				});
			}
		}
	};

	const wrapChunk = (chunk: unknown): void => {
		if (client !== undefined || !Array.isArray(chunk)) return;
		const modules: unknown = chunk[1];
		if (typeof modules !== 'object' || modules === null) return;
		for (const id of Object.keys(modules)) {
			const factory: unknown = Reflect.get(modules, id);
			if (typeof factory !== 'function' || wrappedFactories.has(factory)) continue;
			const wrapped = function (this: unknown, ...args: unknown[]): unknown {
				const result: unknown = Reflect.apply(factory, this, args);
				const module = args[0];
				if (typeof module === 'object' && module !== null) inspectExports(Reflect.get(module, 'exports'));
				return result;
			};
			wrappedFactories.add(wrapped);
			Reflect.set(modules, id, wrapped);
		}
	};

	// ランタイム代入後のpushを含め経由
	const hookArray = (array: unknown): void => {
		if (!Array.isArray(array) || hookedArrays.has(array)) return;
		hookedArrays.add(array);
		for (const chunk of array) wrapChunk(chunk);
		let push: unknown = Reflect.get(array, 'push');
		// 読み取り時点のpushを保持, ランタイムの親push経由の再帰防止
		const hookPush =
			(current: unknown) =>
			(...chunks: unknown[]): unknown => {
				for (const chunk of chunks) wrapChunk(chunk);
				if (typeof current !== 'function') throw new TypeError('webpack chunk push is not a function');
				return Reflect.apply(current, array, chunks);
			};
		Object.defineProperty(array, 'push', {
			configurable: true,
			enumerable: false,
			get: () => hookPush(push),
			set: (next: unknown) => {
				push = next;
			},
		});
	};

	let chunkArray: unknown = Reflect.get(scope, chunkGlobal);
	hookArray(chunkArray);
	Object.defineProperty(scope, chunkGlobal, {
		configurable: true,
		enumerable: true,
		get: () => chunkArray,
		set: (next: unknown) => {
			chunkArray = next;
			hookArray(next);
		},
	});

	Object.defineProperty(scope, bridge, {
		value: Object.freeze({
			ready: async (): Promise<void> => {
				await clientReady;
			},
			graphQLFullResponse: async (operation: unknown, variables: unknown): Promise<unknown> => {
				const instance = await clientReady;
				const method: unknown = Reflect.get(instance, 'graphQLFullResponse');
				if (typeof method !== 'function') throw new TypeError('X API client has no graphQLFullResponse');
				const result: unknown = await Reflect.apply(method, instance, [operation, variables]);
				return result;
			},
		}),
	});
}
