import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { getLogger } from '@logtape/logtape';
import { chromium } from 'playwright';
import { applyBrowserIdentity, browserChannel, detectBrowserIdentity } from './browser-identity.ts';
import { describeUrlForLog, isAllowedBrowserUrl, parseSessionCookies } from './browser-policy.ts';
import { TwitterClientError } from './errors.ts';
import { graphqlOperationNameOf, graphqlRequestVariables, pickRateLimitHeaders } from './rate-limit.ts';
import { TwitterWebAppClient } from './web-app-client.ts';

import type { BrowserIdentity } from './browser-identity.ts';
import type { SessionCookies } from './browser-policy.ts';
import type { RateLimitObservation } from './rate-limit.ts';
import type { BrowserContext, Page, Request } from 'playwright';

const logger = getLogger(['rebird', 'twitter-browser']);

export const browserViewport = { width: 1024, height: 768 } as const;
// Xのログイン画面が余白なしで表示される幅
export const loginViewport = { width: 480, height: 640 } as const;
const appUrl = 'https://x.com/home';
const startupTimeout = Temporal.Duration.from({ seconds: 45 });
const apiUrlPrefix = 'https://x.com/i/api/';
// 応答と要求の対応付け用の保持件数
const maxGraphqlResponses = 100;
const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type BrowserSession = {
	context: BrowserContext;
	page: Page;
	client: TwitterWebAppClient;
	// 現在の文書で読み込まれたスクリプト
	scriptUrls: ReadonlySet<string>;
	// WebアプリがAPI要求へ付与したAuthorizationヘッダ
	apiAuthorization: () => string | undefined;
	// 指定時刻以降に送信したGraphQL要求の応答, 受信順
	graphqlResponses: (operationName: string, sentSince: Temporal.Instant) => RateLimitObservation[];
};

export type TwitterBrowserPoolOptions = {
	profilesDir: string;
	headless: boolean;
	idleTimeout: Temporal.Duration;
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
	#identity: Promise<BrowserIdentity> | undefined;
	#closed = false;

	constructor(options: TwitterBrowserPoolOptions) {
		this.#options = options;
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
		try {
			await context.route('**/*', async route => {
				const url = route.request().url();
				if (isAllowedBrowserUrl(url)) {
					await route.continue();
				} else {
					logger.info('Blocked a browser request to {target} for account {accountId}', { target: describeUrlForLog(url), accountId });
					await route.abort('blockedbyclient');
				}
			});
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
			const graphqlSentAt = new WeakMap<Request, Temporal.Instant>();
			page.on('request', request => {
				if (graphqlOperationNameOf(request.url()) !== undefined) graphqlSentAt.set(request, Temporal.Now.instant());
				if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
					scriptUrls.clear();
				} else if (request.resourceType() === 'script') {
					scriptUrls.add(request.url());
				} else if (request.url().startsWith(apiUrlPrefix)) {
					const authorization = request.headers()['authorization'];
					if (authorization?.startsWith('Bearer ') === true) apiAuthorization = authorization;
				}
			});
			const graphqlResponses: { operationName: string; observation: RateLimitObservation }[] = [];
			page.on('response', response => {
				const request = response.request();
				const operationName = graphqlOperationNameOf(request.url());
				const sentAt = graphqlSentAt.get(request);
				if (operationName === undefined || sentAt === undefined) return;
				const headers = response.headers();
				graphqlResponses.push({
					operationName,
					observation: {
						status: response.status(),
						headers: pickRateLimitHeaders(name => headers[name]),
						sentAt,
						variables: graphqlRequestVariables(request.url(), request.postData()),
					},
				});
				if (graphqlResponses.length > maxGraphqlResponses) graphqlResponses.shift();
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
				graphqlResponses: (operationName, sentSince) =>
					graphqlResponses
						.filter(entry => entry.operationName === operationName && Temporal.Instant.compare(entry.observation.sentAt, sentSince) >= 0)
						.map(entry => entry.observation),
			};
		} catch (error) {
			await context.close().catch(() => undefined);
			throw new TwitterClientError('unavailable', `Could not prepare the browser: ${describe(error)}`, { cause: error });
		}
	}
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

export function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
