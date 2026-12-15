import { chromium } from 'playwright';
import * as v from 'valibot';

import type { BrowserContext, CDPSession, Page } from 'playwright';

// headless時も通常起動と同じChromiumバイナリを使用
export const browserChannel = 'chromium';

const brandVersionSchema = v.object({ brand: v.string(), version: v.string() });

// Chrome DevTools ProtocolのEmulation.UserAgentMetadata
const userAgentMetadataSchema = v.object({
	brands: v.array(brandVersionSchema),
	fullVersionList: v.array(brandVersionSchema),
	platform: v.string(),
	platformVersion: v.string(),
	architecture: v.string(),
	model: v.string(),
	mobile: v.boolean(),
	bitness: v.string(),
	wow64: v.boolean(),
	formFactors: v.array(v.string()),
});

const detectedSchema = v.object({ userAgent: v.string(), metadata: userAgentMetadataSchema });

export type BrowserIdentity = v.InferOutput<typeof detectedSchema>;

const detectionUrl = 'https://browser-identity.invalid/';
const highEntropyHints = ['architecture', 'bitness', 'formFactors', 'fullVersionList', 'model', 'platformVersion', 'wow64'];

// headless時のみ付与される製品名の除去
export function toHeadedUserAgent(userAgent: string): string {
	return userAgent.replace(/\bHeadlessChrome\//, 'Chrome/');
}

// 起動するChromium自身のUser-AgentとClient Hints
export async function detectBrowserIdentity(): Promise<BrowserIdentity> {
	const browser = await chromium.launch({
		channel: browserChannel,
		headless: true,
		handleSIGINT: false,
		handleSIGTERM: false,
		handleSIGHUP: false,
	});
	try {
		const page = await browser.newPage();
		// userAgentDataはsecure context限定, 通信なしのHTTPS文書を用意
		await page.route(detectionUrl, route => route.fulfill({ contentType: 'text/html', body: '' }));
		await page.goto(detectionUrl);
		const detected = await page.evaluate(async hints => {
			const userAgentData: { getHighEntropyValues(hints: string[]): Promise<unknown> } = Reflect.get(navigator, 'userAgentData');
			return { userAgent: navigator.userAgent, metadata: await userAgentData.getHighEntropyValues(hints) };
		}, highEntropyHints);
		const identity = v.parse(detectedSchema, detected);
		return { ...identity, userAgent: toHeadedUserAgent(identity.userAgent) };
	} finally {
		await browser.close();
	}
}

// PlaywrightのCDPSessionは子セッション宛て送信不可, 非flatten方式で中継
const autoAttachParams = { autoAttach: true, waitForDebuggerOnStart: true, flatten: false };

// --user-agent指定時のClient Hints高エントロピー値欠落の補完
export async function applyBrowserIdentity(context: BrowserContext, page: Page, identity: BrowserIdentity): Promise<CDPSession> {
	const session = await context.newCDPSession(page);
	const handle = targetHandler(identity, (sessionId, message) => {
		void session.send('Target.sendMessageToTarget', { sessionId, message }).catch(() => undefined);
	});
	session.on('Target.attachedToTarget', params => handle({ method: 'Target.attachedToTarget', params }));
	session.on('Target.receivedMessageFromTarget', params => handle({ method: 'Target.receivedMessageFromTarget', params }));
	session.on('Target.detachedFromTarget', params => handle({ method: 'Target.detachedFromTarget', params }));
	await session.send('Emulation.setUserAgentOverride', userAgentOverride(identity));
	await session.send('Target.setAutoAttach', autoAttachParams);
	return session;
}

function userAgentOverride(identity: BrowserIdentity) {
	return { userAgent: identity.userAgent, userAgentMetadata: identity.metadata };
}

type CdpEvent = { method?: string; params?: object };
type SendToTarget = (sessionId: string, message: string) => void;

// 子ターゲットは起動停止状態で接続, 上書き後に再開
export function targetHandler(identity: BrowserIdentity, sendToTarget: SendToTarget): (event: CdpEvent) => void {
	const children = new Map<string, (event: CdpEvent) => void>();
	let nextId = 1;
	return event => {
		const sessionId: unknown = event.params === undefined ? undefined : Reflect.get(event.params, 'sessionId');
		if (typeof sessionId !== 'string') return;
		switch (event.method) {
			case 'Target.attachedToTarget': {
				const send = (method: string, params: object) => sendToTarget(sessionId, JSON.stringify({ id: nextId++, method, params }));
				children.set(
					sessionId,
					targetHandler(identity, (childSessionId, message) => send('Target.sendMessageToTarget', { sessionId: childSessionId, message })),
				);
				// Emulation未対応ターゲットはエラー応答のみ
				send('Emulation.setUserAgentOverride', userAgentOverride(identity));
				send('Target.setAutoAttach', autoAttachParams);
				send('Runtime.runIfWaitingForDebugger', {});
				break;
			}
			case 'Target.receivedMessageFromTarget': {
				const message: unknown = event.params === undefined ? undefined : Reflect.get(event.params, 'message');
				if (typeof message === 'string') children.get(sessionId)?.(parseEvent(message));
				break;
			}
			case 'Target.detachedFromTarget':
				children.delete(sessionId);
				break;
		}
	};
}

function parseEvent(message: string): CdpEvent {
	try {
		const parsed: unknown = JSON.parse(message);
		return typeof parsed === 'object' && parsed !== null ? parsed : {};
	} catch {
		return {};
	}
}
