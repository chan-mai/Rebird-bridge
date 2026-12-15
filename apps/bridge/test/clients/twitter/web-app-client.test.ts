import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { installWebAppHook, webAppHookScript } from '../../../src/clients/twitter/web-app-client.ts';

const chunkGlobal = 'webpackChunk_test';
const bridgeName = 'testBridge';

type ModuleRecord = { exports: Record<string, unknown> };
type Factory = (module: ModuleRecord, exports: Record<string, unknown>, require: WebpackRequire) => void;
type WebpackRequire = ((id: string) => Record<string, unknown>) & { d: (exports: object, definition: unknown) => void };
type Chunk = [string[], Record<string, Factory>];

// webpack 5のjsonpランタイム相当
function startWebpackRuntime(scope: Record<string, unknown>): WebpackRequire {
	const factories = new Map<string, Factory>();
	const cache = new Map<string, ModuleRecord>();
	const require = Object.assign(
		(id: string) => {
			const cached = cache.get(id);
			if (cached !== undefined) return cached.exports;
			const factory = factories.get(id);
			if (factory === undefined) throw new Error(`Unknown module ${id}`);
			const module: ModuleRecord = { exports: {} };
			cache.set(id, module);
			factory.call(module.exports, module, module.exports, require);
			return module.exports;
		},
		{
			d: (exports: object, definition: unknown) => {
				if (Array.isArray(definition)) {
					let i = 0;
					while (i < definition.length) {
						const key: unknown = definition[i++];
						const binding: unknown = definition[i++];
						if (typeof key !== 'string') throw new TypeError('Invalid export name');
						const descriptor: PropertyDescriptor =
							typeof binding === 'function'
								? { enumerable: true, get: () => Reflect.apply(binding, undefined, []) }
								: { enumerable: true, value: definition[i++] };
						if (!Object.hasOwn(exports, key)) Object.defineProperty(exports, key, descriptor);
					}
					return;
				}
				if (typeof definition !== 'object' || definition === null) throw new TypeError('Invalid export definition');
				for (const [key, getter] of Object.entries(definition)) {
					if (!Object.hasOwn(exports, key)) Object.defineProperty(exports, key, { enumerable: true, get: getter });
				}
			},
		},
	);
	const install = (parent: unknown, chunk: Chunk) => {
		for (const [id, factory] of Object.entries(chunk[1])) factories.set(id, factory);
		if (typeof parent === 'function') Reflect.apply(parent, undefined, [chunk]);
	};
	const existing: unknown = scope[chunkGlobal];
	scope[chunkGlobal] = Array.isArray(existing) ? existing : [];
	const chunks: unknown = scope[chunkGlobal];
	if (!Array.isArray(chunks)) throw new Error('Chunk array is missing');
	for (const chunk of chunks) install(undefined, chunk);
	const parentPush: unknown = chunks.push;
	if (typeof parentPush !== 'function') throw new Error('Chunk push is missing');
	chunks.push = (chunk: Chunk) => {
		install(parentPush.bind(chunks), chunk);
		return chunks.length;
	};
	return require;
}

// X Webアプリ準拠, graphQLFullResponseはインスタンス所有
class ApiClient {
	readonly calls: unknown[][] = [];
	readonly graphQLFullResponse = (operation: unknown, variables: unknown): Promise<unknown> => {
		this.calls.push(['graphQLFullResponse', operation, variables]);
		return this.dispatch({ path: '/graphql' }).then(() => ({ data: { ok: true } }));
	};
	dispatch(request: unknown): Promise<unknown> {
		this.calls.push(['dispatch', request]);
		return Promise.resolve({ data: {} });
	}
	get(): void {}
	post(): void {}
	delete(): void {}
}

const vendorChunk: Chunk = [
	['vendor'],
	{
		placeholder: (module, _exports, require) => {
			require.d(module.exports, ['getPlaceholder', 0, () => 'x', 'placeholderPattern', 0, /\{\{\w+\}\}/]);
		},
	},
];
const clientChunk: Chunk = [
	['main'],
	{
		api: (module, _exports, require) => {
			require.d(module.exports, ['default', () => ApiClient, 'version', 0, 1]);
		},
		legacy: (module, _exports, require) => {
			require.d(module.exports, { helper: () => () => 'helper' });
		},
		commonjs: function (this: unknown) {
			if (typeof this === 'object' && this !== null) Reflect.set(this, 'name', 'commonjs');
		},
	},
];

function readBridge(scope: object): {
	ready: () => Promise<void>;
	graphQLFullResponse: (operation: unknown, variables: unknown) => Promise<unknown>;
} {
	const bridge: unknown = Reflect.get(scope, bridgeName);
	if (typeof bridge !== 'object' || bridge === null) throw new Error('Bridge is missing');
	const ready: unknown = Reflect.get(bridge, 'ready');
	const graphQLFullResponse: unknown = Reflect.get(bridge, 'graphQLFullResponse');
	if (typeof ready !== 'function' || typeof graphQLFullResponse !== 'function') throw new Error('Bridge methods are missing');
	return {
		ready: () => Reflect.apply(ready, bridge, []),
		graphQLFullResponse: (operation, variables) => Reflect.apply(graphQLFullResponse, bridge, [operation, variables]),
	};
}

describe('installWebAppHook', () => {
	it('require.dの配列形式とオブジェクト形式の定義, CommonJSの動作を維持', () => {
		const scope: Record<string, unknown> = {};
		installWebAppHook(scope, chunkGlobal, bridgeName);
		const require = startWebpackRuntime(scope);
		const chunks = scope[chunkGlobal];
		if (!Array.isArray(chunks)) throw new Error('Chunk array is missing');
		chunks.push(vendorChunk);
		chunks.push(clientChunk);

		const placeholder = require('placeholder');
		expect(placeholder.placeholderPattern).toBeInstanceOf(RegExp);
		expect(typeof placeholder.getPlaceholder).toBe('function');
		expect(require('api').version).toBe(1);
		expect(require('api').default).toBe(ApiClient);
		const helper: unknown = require('legacy').helper;
		expect(typeof helper === 'function' ? Reflect.apply(helper, undefined, []) : undefined).toBe('helper');
		expect(require('commonjs').name).toBe('commonjs');
	});

	it('ランタイム前後で読み込まれたチャンクからAPIクライアントを捕捉', async () => {
		const scope: Record<string, unknown> = {};
		installWebAppHook(scope, chunkGlobal, bridgeName);
		const early: unknown = (scope[chunkGlobal] = []);
		if (!Array.isArray(early)) throw new Error('Chunk array is missing');
		early.push(clientChunk);
		const require = startWebpackRuntime(scope);
		const chunks = scope[chunkGlobal];
		if (!Array.isArray(chunks)) throw new Error('Chunk array is missing');
		chunks.push(vendorChunk);
		require('placeholder');

		const Client: unknown = require('api').default;
		if (typeof Client !== 'function') throw new Error('Client class is missing');
		const instance: unknown = Reflect.construct(Client, []);
		if (!(instance instanceof ApiClient)) throw new Error('Client instance is missing');
		await instance.dispatch({ path: '/home' });

		const bridge = readBridge(scope);
		await bridge.ready();
		const operation = { queryId: 'q', operationName: 'UserByScreenName' };
		await expect(bridge.graphQLFullResponse(operation, { screen_name: 'x' })).resolves.toEqual({ data: { ok: true } });
		expect(instance.calls).toContainEqual(['graphQLFullResponse', operation, { screen_name: 'x' }]);
	});

	it('初期化スクリプトを独立したグローバルスコープで実行', () => {
		const context = createContext({});
		runInContext(webAppHookScript(), context);
		expect(runInContext('typeof __rebirdTwitterWebApp.ready', context)).toBe('function');
		expect(
			runInContext('Object.getOwnPropertyDescriptor(globalThis, "webpackChunk_twitter_responsive_web").set !== undefined', context),
		).toBe(true);
	});
});
