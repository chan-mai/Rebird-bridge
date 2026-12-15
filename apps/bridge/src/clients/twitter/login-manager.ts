import { getLogger } from '@logtape/logtape';
import { describeUrlForLog } from './browser-policy.ts';
import { browserViewport, describe, loginViewport, readSessionCookies } from './browser-pool.ts';
import { decodeOnboardingActionBody, summarizeOnboardingActionResponse } from './responses.ts';
import { readViewer } from './web-client.ts';

import type {
	TwitterLogin,
	TwitterLoginEvent,
	TwitterLoginFrame,
	TwitterLoginGateway,
	TwitterLoginHandlers,
	TwitterLoginInput,
	TwitterLoginState,
} from '../../services/twitter-gateway.ts';
import type { BrowserSession, TwitterBrowserPool } from './browser-pool.ts';
import type { OnboardingActionSummary } from './responses.ts';
import type { BrowserContext, Page, Request, Response } from 'playwright';

const logger = getLogger(['rebird', 'twitter-login']);

const loginUrl = 'https://x.com/i/flow/login';
const onboardingActionPrefix = '/onboarding/web/actions/';
const cookiePollInterval = Temporal.Duration.from({ seconds: 1 });
const screencastQuality = 60;
const screencastFps = 5;

export class TwitterLoginManager implements TwitterLoginGateway {
	readonly #pool: TwitterBrowserPool;
	readonly #timeout: Temporal.Duration;
	readonly #logins = new Map<string, LoginSession>();

	constructor(deps: { pool: TwitterBrowserPool; timeout: Temporal.Duration }) {
		this.#pool = deps.pool;
		this.#timeout = deps.timeout;
	}

	start(accountId: string, handlers: TwitterLoginHandlers): TwitterLogin {
		const existing = this.#logins.get(accountId);
		if (existing !== undefined && !existing.finished) return existing;
		const login = new LoginSession(accountId, handlers, this.#timeout);
		this.#logins.set(accountId, login);
		void this.#pool
			.run(accountId, session => login.run(session))
			.catch((error: unknown) => login.fail(describe(error)))
			.finally(() => {
				if (this.#logins.get(accountId) === login) this.#logins.delete(accountId);
				void handlers.onClosed(login.state()).catch((error: unknown) => logger.error('Login cleanup failed: {error}', { error }));
			});
		return login;
	}

	find(accountId: string): TwitterLogin | undefined {
		return this.#logins.get(accountId);
	}

	async cancelAll(): Promise<void> {
		await Promise.all([...this.#logins.values()].map(login => login.cancel()));
	}
}

class LoginSession implements TwitterLogin {
	readonly accountId: string;
	readonly #handlers: TwitterLoginHandlers;
	readonly #timeout: Temporal.Duration;
	readonly #listeners = new Set<(event: TwitterLoginEvent) => void>();
	readonly #abort = new AbortController();
	#state: TwitterLoginState = { status: 'waiting' };
	#lastFrame: TwitterLoginFrame | undefined;
	#session: BrowserSession | undefined;

	constructor(accountId: string, handlers: TwitterLoginHandlers, timeout: Temporal.Duration) {
		this.accountId = accountId;
		this.#handlers = handlers;
		this.#timeout = timeout;
	}

	get finished(): boolean {
		return this.#state.status !== 'waiting' && this.#state.status !== 'verifying';
	}

	state(): TwitterLoginState {
		return this.#state;
	}

	subscribe(listener: (event: TwitterLoginEvent) => void): () => void {
		this.#listeners.add(listener);
		listener({ type: 'state', state: this.#state });
		if (this.#lastFrame !== undefined && !this.finished) listener({ type: 'frame', frame: this.#lastFrame });
		return () => this.#listeners.delete(listener);
	}

	async input(input: TwitterLoginInput): Promise<void> {
		const page = this.#session?.page;
		if (page === undefined || this.#state.status !== 'waiting') return;
		switch (input.type) {
			case 'click':
				await page.mouse.click(input.x, input.y);
				break;
			case 'scroll':
				await page.mouse.move(input.x, input.y);
				await page.mouse.wheel(0, input.deltaY);
				break;
			case 'text':
				await page.keyboard.insertText(input.text);
				break;
			case 'key':
				await page.keyboard.press(input.key);
				break;
		}
	}

	async cancel(): Promise<void> {
		this.#abort.abort();
	}

	fail(error: string): void {
		if (!this.finished) this.#setState({ status: 'failed', error });
	}

	async run(session: BrowserSession): Promise<void> {
		this.#session = session;
		const timer = setTimeout(() => this.#abort.abort(), this.#timeout.total('milliseconds'));
		const stopObserving = observeLoginTraffic(session.context, this.accountId);
		try {
			// 失効済みセッションの残存Cookieによる誤判定防止
			await session.context.clearCookies();
			await session.page.setViewportSize(loginViewport);
			await session.page.screencast.start({
				onFrame: frame =>
					this.#emitFrame({ data: frame.data.toString('base64'), width: frame.viewportWidth, height: frame.viewportHeight }),
				size: loginViewport,
				quality: screencastQuality,
				fps: screencastFps,
			});
			await session.page.goto(loginUrl);
			await this.#waitForSignIn(session);
			await session.page.screencast.stop();
			this.#setState({ status: 'verifying' });
			const viewer = await readViewer(session);
			await this.#handlers.onSignedIn(viewer);
			this.#setState({ status: 'completed' });
		} catch (error) {
			if (this.#abort.signal.aborted) {
				this.#setState({ status: 'cancelled' });
			} else {
				this.fail(describe(error));
			}
		} finally {
			clearTimeout(timer);
			stopObserving();
			await session.page.screencast.stop().catch(() => undefined);
			await session.page.setViewportSize(browserViewport).catch(() => undefined);
			this.#session = undefined;
		}
	}

	async #waitForSignIn(session: BrowserSession): Promise<void> {
		const signal = this.#abort.signal;
		while (!signal.aborted) {
			if ((await readSessionCookies(session)).signedIn) return;
			await new Promise(resolve => setTimeout(resolve, cookiePollInterval.total('milliseconds')));
		}
		throw new Error('Login was cancelled');
	}

	#emitFrame(frame: TwitterLoginFrame): void {
		this.#lastFrame = frame;
		for (const listener of this.#listeners) listener({ type: 'frame', frame });
	}

	#setState(state: TwitterLoginState): void {
		this.#state = state;
		if (this.finished) this.#lastFrame = undefined;
		for (const listener of this.#listeners) listener({ type: 'state', state });
	}
}

// ログイン停止の原因調査用, 本文とクエリは除外
function observeLoginTraffic(context: BrowserContext, accountId: string): () => void {
	const onPage = (page: Page) => {
		logger.info('Login opened a new page {target} for account {accountId}', { target: describeUrlForLog(page.url()), accountId });
	};
	const onResponse = (response: Response) => {
		if (response.request().method() === 'GET') return;
		logger.info('Login request {method} {target} returned {status} for account {accountId}', {
			method: response.request().method(),
			target: describeUrlForLog(response.url()),
			status: response.status(),
			accountId,
		});
		const url = new URL(response.url());
		if (url.hostname === 'jf.x.com' && url.pathname.startsWith(onboardingActionPrefix)) void logOnboardingAction(response, accountId);
	};
	const onRequestFailed = (request: Request) => {
		logger.info('Login request {method} {target} failed with {error} for account {accountId}', {
			method: request.method(),
			target: describeUrlForLog(request.url()),
			error: request.failure()?.errorText ?? 'unknown',
			accountId,
		});
	};
	context.on('page', onPage);
	context.on('response', onResponse);
	context.on('requestfailed', onRequestFailed);
	return () => {
		context.off('page', onPage);
		context.off('response', onResponse);
		context.off('requestfailed', onRequestFailed);
	};
}

async function logOnboardingAction(response: Response, accountId: string): Promise<void> {
	let summary: OnboardingActionSummary | 'unreadable';
	try {
		summary = summarizeOnboardingActionResponse(decodeOnboardingActionBody(await response.body()));
	} catch {
		summary = 'unreadable';
	}
	logger.info('Login onboarding action {target} returned {summary} for account {accountId}', {
		target: describeUrlForLog(response.url()),
		summary,
		accountId,
	});
}
