import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { getLogger } from '@logtape/logtape';
import { chromium } from 'playwright';
import { applyBrowserIdentity, browserChannel, detectBrowserIdentity } from './browser-identity.ts';
import { describeUrlForLog, isAllowedBrowserUrl, parseSessionCookies } from './browser-policy.ts';
import { TwitterClientError } from './errors.ts';
import { hasRateLimitedError, isRateLimitRejection, rateLimitEndpoint, TwitterRateLimits } from './rate-limit.ts';
import { TwitterWebAppClient } from './web-app-client.ts';

import type { BrowserIdentity } from './browser-identity.ts';
import type { SessionCookies } from './browser-policy.ts';
import type { AccountRateLimits, ObservedResponse } from './rate-limit.ts';
import type { BrowserContext, Page, Request, Response, Route } from 'playwright';

const logger = getLogger(['rebird', 'twitter-browser']);

export const browserViewport = { width: 1024, height: 768 } as const;
// Xのログイン画面が余白なしで表示される幅
export const loginViewport = { width: 480, height: 640 } as const;
const appUrl = 'https://x.com/home';
const startupTimeout = Temporal.Duration.from({ seconds: 45 });
const apiUrlPrefix = 'https://x.com/i/api/';
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// 送信済み要求の応答の待機上限
const responseWaitTimeout = Temporal.Duration.from({ seconds: 5 });

export type BrowserSession = {
	context: BrowserContext;
	page: Page;
	client: TwitterWebAppClient;
	// 現在の文書で読み込まれたスクリプト
	scriptUrls: ReadonlySet<string>;
	// WebアプリがAPI要求へ付与したAuthorizationヘッダ
	apiAuthorization: () => string | undefined;
	// API応答から記録したレート制限
	rateLimits: AccountRateLimits;
	// レート制限で送信前に中断した要求
	rateLimitedRequests: WeakSet<Request>;
	// レート制限対象APIの要求ごとの応答
	observedResponses: WeakMap<Request, ObservedResponse>;
};

export type TwitterBrowserPoolOptions = {
	profilesDir: string;
	headless: boolean;
	idleTimeout: Temporal.Duration;
	rateLimits?: TwitterRateLimits;
};

type PoolEntry = {
	lock: Promise<void>;
	session: BrowserSession | undefined;
	idleTimer: NodeJS.Timeout | undefined;
};

// アカウントごとの永続プロファイル, 操作は直列実行
export class TwitterBrowserPool {
	readonly #options: TwitterBrowserPoolOptions;
	readonly #entries = new Map<string, PoolEntry>();
	readonly #rateLimits: TwitterRateLimits;
	#identity: Promise<BrowserIdentity> | undefined;
	#closed = false;

	constructor(options: TwitterBrowserPoolOptions) {
		this.#options = options;
		this.#rateLimits = options.rateLimits ?? new TwitterRateLimits();
	}

	run<T>(accountId: string, task: (session: BrowserSession) => Promise<T>): Promise<T> {
		if (this.#closed) {
			return Promise.reject(new TwitterClientError('unavailable', 'Browser pool is shut down'));
		}
		const entry = this.#entry(accountId);
		return this.#withLock(entry, async () => {
			clearTimeout(entry.idleTimer);
			try {
				entry.session ??= await this.#launch(accountId, entry);
				return await task(entry.session);
			} finally {
				this.#scheduleIdleClose(entry);
			}
		});
	}

	async removeProfile(accountId: string): Promise<void> {
		const entry = this.#entry(accountId);
		await this.#withLock(entry, async () => {
			clearTimeout(entry.idleTimer);
			await closeSession(entry);
			await rm(this.#profileDir(accountId), { recursive: true, force: true });
		});
		this.#entries.delete(accountId);
		this.#rateLimits.forget(accountId);
	}

	// Cookieでの再認証時
	forgetRateLimits(accountId: string): void {
		this.#rateLimits.forget(accountId);
	}

	// ブラウザ起動なしで参照
	rateLimitedUntil(accountId: string, endpoint: string): Temporal.Instant | undefined {
		return this.#rateLimits.forAccount(accountId).limitedUntil(endpoint);
	}

	async closeAll(): Promise<void> {
		this.#closed = true;
		await Promise.all(
			[...this.#entries.values()].map(entry =>
				this.#withLock(entry, async () => {
					clearTimeout(entry.idleTimer);
					await closeSession(entry);
				}),
			),
		);
	}

	#entry(accountId: string): PoolEntry {
		// プロファイルのパスに使用, ディレクトリトラバーサル防止
		if (!accountIdPattern.test(accountId)) {
			throw new TwitterClientError('unavailable', 'Invalid Twitter account ID');
		}
		let entry = this.#entries.get(accountId);
		if (entry === undefined) {
			entry = { lock: Promise.resolve(), session: undefined, idleTimer: undefined };
			this.#entries.set(accountId, entry);
		}
		return entry;
	}

	#withLock<T>(entry: PoolEntry, task: () => Promise<T>): Promise<T> {
		const result = entry.lock.then(task);
		entry.lock = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	#scheduleIdleClose(entry: PoolEntry): void {
		clearTimeout(entry.idleTimer);
		entry.idleTimer = setTimeout(() => {
			void this.#withLock(entry, () => closeSession(entry));
		}, this.#options.idleTimeout.total('milliseconds'));
		entry.idleTimer.unref();
	}

	#profileDir(accountId: string): string {
		return join(this.#options.profilesDir, accountId);
	}

	// 失敗時は次回起動で再検出
	#browserIdentity(): Promise<BrowserIdentity> {
		this.#identity ??= detectBrowserIdentity().catch((error: unknown) => {
			this.#identity = undefined;
			throw error;
		});
		return this.#identity;
	}

	async #launch(accountId: string, entry: PoolEntry): Promise<BrowserSession> {
		let context: BrowserContext;
		// headless時のUser-Agentを通常起動時の値へ統一
		let identity: BrowserIdentity | undefined;
		try {
			identity = this.#options.headless ? await this.#browserIdentity() : undefined;
			context = await chromium.launchPersistentContext(this.#profileDir(accountId), {
				channel: browserChannel,
				headless: this.#options.headless,
				args: [
					// navigator.webdriver自動操作フラグ除去
					'--disable-blink-features=AutomationControlled',
					...(identity === undefined ? [] : [`--user-agent=${identity.userAgent}`]),
				],
				viewport: browserViewport,
				serviceWorkers: 'block',
				handleSIGINT: false,
				handleSIGTERM: false,
				handleSIGHUP: false,
			});
		} catch (error) {
			throw new TwitterClientError('unavailable', `Could not launch the browser: ${describe(error)}`, { cause: error });
		}
		// ウィンドウ終了時は次回操作で再起動
		context.on('close', () => {
			if (entry.session?.context === context) entry.session = undefined;
		});
		const rateLimits = this.#rateLimits.forAccount(accountId);
		const rateLimitedRequests = new WeakSet<Request>();
		try {
			await context.route('**/*', route => routeBrowserRequest(route, accountId, rateLimits, rateLimitedRequests));
			const page = context.pages()[0] ?? (await context.newPage());
			if (identity !== undefined) await applyBrowserIdentity(context, page, identity);
			for (const other of context.pages()) {
				if (other !== page) await other.close();
			}
			// Webアプリの異常調査用
			page.on('pageerror', error => {
				logger.warn('X web app error for account {accountId}: {message}', { accountId, message: error.stack ?? error.message });
			});
			page.on('console', message => {
				if (message.type() === 'error') {
					logger.warn('X web app console error for account {accountId}: {message}', { accountId, message: message.text() });
				}
			});
			// Resource Timing非依存の記録
			const scriptUrls = new Set<string>();
			let apiAuthorization: string | undefined;
			page.on('request', request => {
				if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
					scriptUrls.clear();
				} else if (request.resourceType() === 'script') {
					scriptUrls.add(request.url());
				} else if (request.url().startsWith(apiUrlPrefix)) {
					const authorization = request.headers()['authorization'];
					if (authorization?.startsWith('Bearer ') === true) apiAuthorization = authorization;
				}
			});
			// Webアプリ自身の要求含め記録
			const observedResponses = new WeakMap<Request, ObservedResponse>();
			page.on('response', response => {
				void observeResponse(response, rateLimits, observedResponses, Temporal.Now.instant());
			});
			context.on('page', opened => {
				if (opened !== page) void opened.close();
			});
			const client = new TwitterWebAppClient(page);
			await client.install();
			return {
				context,
				page,
				client,
				scriptUrls,
				apiAuthorization: () => apiAuthorization,
				rateLimits,
				rateLimitedRequests,
				observedResponses,
			};
		} catch (error) {
			await context.close().catch(() => undefined);
			throw new TwitterClientError('unavailable', `Could not prepare the browser: ${describe(error)}`, { cause: error });
		}
	}
}

// 制限対象APIの応答の記録, 429以外のGraphQL応答は本文のコード88含め確認
export async function observeResponse(
	response: Pick<Response, 'url' | 'status' | 'headers' | 'request' | 'text'>,
	rateLimits: Pick<AccountRateLimits, 'record' | 'reject'>,
	observedResponses: WeakMap<Request, ObservedResponse>,
	receivedAt: Temporal.Instant,
): Promise<void> {
	const endpoint = rateLimitEndpoint(response.url());
	if (endpoint === undefined) return;
	const observed: ObservedResponse = { status: response.status(), headers: response.headers(), receivedAt };
	observedResponses.set(response.request(), observed);
	rateLimits.record(response.url(), observed.status, observed.headers);
	// 429はヘッダで記録済み
	if (!endpoint.startsWith('graphql/') || observed.status === 429) return;
	const rejectedByCode = response.text().then(
		body => {
			const parsed = parseJsonBody(body);
			if (!hasRateLimitedError(parsed)) return false;
			rateLimits.reject(endpoint, observed);
			return isRateLimitRejection(parsed);
		},
		() => false,
	);
	observed.rejectedByCode = rejectedByCode;
	await rejectedByCode;
}

function parseJsonBody(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

// 許可外の接続先と制限中のAPIへの要求を中断, Webアプリ自身の要求含む
export async function routeBrowserRequest(
	route: Pick<Route, 'request' | 'continue' | 'abort'>,
	accountId: string,
	rateLimits: Pick<AccountRateLimits, 'limitedUntil'>,
	rateLimitedRequests: WeakSet<Request>,
): Promise<void> {
	const request = route.request();
	const url = request.url();
	if (!isAllowedBrowserUrl(url)) {
		logger.info('Blocked a browser request to {target} for account {accountId}', { target: describeUrlForLog(url), accountId });
		await route.abort('blockedbyclient');
		return;
	}
	const endpoint = rateLimitEndpoint(url);
	const limitedUntil = endpoint === undefined ? undefined : rateLimits.limitedUntil(endpoint);
	if (limitedUntil !== undefined) {
		logger.debug('Blocked a rate limited request to {endpoint} for account {accountId} until {limitedUntil}', {
			endpoint,
			accountId,
			limitedUntil: limitedUntil.toString(),
		});
		rateLimitedRequests.add(request);
		await route.abort('blockedbyclient');
		return;
	}
	await route.continue();
}

async function closeSession(entry: PoolEntry): Promise<void> {
	const session = entry.session;
	entry.session = undefined;
	await session?.context.close().catch((error: unknown) => logger.warn('Failed to close a browser: {error}', { error }));
}

export async function readSessionCookies(session: BrowserSession): Promise<SessionCookies> {
	return parseSessionCookies(await session.context.cookies('https://x.com'));
}

// X WebアプリのAPIクライアント生成まで待機
export async function openWebApp(session: BrowserSession, url: string = appUrl): Promise<void> {
	try {
		await withTimeout(
			(async () => {
				await session.page.goto(url);
				await session.client.waitReady();
			})(),
			startupTimeout,
		);
	} catch (error) {
		const cookies = await readSessionCookies(session);
		if (!cookies.signedIn) {
			throw new TwitterClientError('session_expired', 'Twitter session is signed out', { cause: error });
		}
		throw new TwitterClientError('unavailable', `X web app did not start: ${describe(error)}`, { cause: error });
	}
}

export async function withTimeout<T>(promise: Promise<T>, timeout: Temporal.Duration): Promise<T> {
	// タイムアウト後のunhandled rejection防止
	promise.catch(() => undefined);
	let timer: NodeJS.Timeout | undefined;
	const expired = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`Timed out after ${timeout.toString()}`)), timeout.total('milliseconds'));
	});
	try {
		return await Promise.race([promise, expired]);
	} finally {
		clearTimeout(timer);
	}
}

// 当該要求のルートでの中断と応答, 要求を一意に特定できない時はundefined
export type RequestOutcome = { blocked: true } | { blocked: false; response: ObservedResponse | undefined };

// 監視開始後に出た条件に合う要求, Webアプリ自身の要求との区別用
export function watchRequest(
	session: Pick<BrowserSession, 'page' | 'rateLimitedRequests' | 'observedResponses'>,
	matches: (request: Request) => boolean,
): { outcome: () => Promise<RequestOutcome | undefined>; stop: () => void } {
	const candidates: Request[] = [];
	const listener = (request: Request) => {
		if (matches(request)) candidates.push(request);
	};
	session.page.on('request', listener);
	return {
		// 候補が1件の時だけ帰属, 同じ条件の要求が重なった時は特定不能
		outcome: async () => {
			session.page.off('request', listener);
			const [matched, ...others] = candidates;
			if (matched === undefined || others.length > 0) return undefined;
			if (session.rateLimitedRequests.has(matched)) return { blocked: true };
			await withTimeout(matched.response(), responseWaitTimeout).catch(() => undefined);
			return { blocked: false, response: session.observedResponses.get(matched) };
		},
		stop: () => {
			session.page.off('request', listener);
		},
	};
}

// 当該応答がコード88でdataなし, 本文未取得と待機上限超過はfalse
export async function isRejectedByRateLimitCode(response: ObservedResponse): Promise<boolean> {
	if (response.rejectedByCode === undefined) return false;
	return withTimeout(response.rejectedByCode, responseWaitTimeout).catch(() => false);
}

export function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
