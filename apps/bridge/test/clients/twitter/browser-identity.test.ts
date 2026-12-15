import { describe, expect, it } from 'vitest';
import { targetHandler, toHeadedUserAgent } from '../../../src/clients/twitter/browser-identity.ts';

import type { BrowserIdentity } from '../../../src/clients/twitter/browser-identity.ts';

const identity: BrowserIdentity = {
	userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/160.0.0.0 Safari/537.36',
	metadata: {
		brands: [{ brand: 'Chromium', version: '160' }],
		fullVersionList: [{ brand: 'Chromium', version: '160.0.8195.19' }],
		platform: 'Linux',
		platformVersion: '',
		architecture: 'x86',
		model: '',
		mobile: false,
		bitness: '64',
		wow64: false,
		formFactors: ['Desktop'],
	},
};

type Sent = { sessionId: string; message: { id: number; method: string; params: Record<string, unknown> } };

function record(): { sent: Sent[]; send: (sessionId: string, message: string) => void } {
	const sent: Sent[] = [];
	return { sent, send: (sessionId, message) => sent.push({ sessionId, message: JSON.parse(message) as Sent['message'] }) };
}

describe('toHeadedUserAgent', () => {
	it('HeadlessChromeの製品名をChromeへ置換', () => {
		expect(
			toHeadedUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/160.0.0.0 Safari/537.36'),
		).toBe(identity.userAgent);
	});

	it('通常起動時のUser-Agentは変更なし', () => {
		expect(toHeadedUserAgent(identity.userAgent)).toBe(identity.userAgent);
	});
});

describe('targetHandler', () => {
	it('接続した子ターゲットへ上書き, 自動接続, 再開の順に送信', () => {
		const { sent, send } = record();
		targetHandler(identity, send)({ method: 'Target.attachedToTarget', params: { sessionId: 'child' } });
		expect(sent.map(entry => [entry.sessionId, entry.message.method])).toEqual([
			['child', 'Emulation.setUserAgentOverride'],
			['child', 'Target.setAutoAttach'],
			['child', 'Runtime.runIfWaitingForDebugger'],
		]);
		expect(sent[0]?.message.params).toEqual({ userAgent: identity.userAgent, userAgentMetadata: identity.metadata });
		expect(sent[1]?.message.params).toEqual({ autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
		expect(new Set(sent.map(entry => entry.message.id)).size).toBe(sent.length);
	});

	it('孫ターゲットへの送信は子セッション経由で中継', () => {
		const { sent, send } = record();
		const handle = targetHandler(identity, send);
		handle({ method: 'Target.attachedToTarget', params: { sessionId: 'child' } });
		sent.length = 0;
		handle({
			method: 'Target.receivedMessageFromTarget',
			params: { sessionId: 'child', message: JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'grandchild' } }) },
		});
		expect(sent.map(entry => [entry.sessionId, entry.message.method])).toEqual([
			['child', 'Target.sendMessageToTarget'],
			['child', 'Target.sendMessageToTarget'],
			['child', 'Target.sendMessageToTarget'],
		]);
		const relayed = sent.map(entry => {
			expect(entry.message.params['sessionId']).toBe('grandchild');
			return (JSON.parse(String(entry.message.params['message'])) as Sent['message']).method;
		});
		expect(relayed).toEqual(['Emulation.setUserAgentOverride', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger']);
	});

	it('切断済みと不正なメッセージは無視', () => {
		const { sent, send } = record();
		const handle = targetHandler(identity, send);
		handle({ method: 'Target.attachedToTarget', params: { sessionId: 'child' } });
		handle({ method: 'Target.detachedFromTarget', params: { sessionId: 'child' } });
		sent.length = 0;
		handle({
			method: 'Target.receivedMessageFromTarget',
			params: { sessionId: 'child', message: JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'grandchild' } }) },
		});
		handle({ method: 'Target.receivedMessageFromTarget', params: { sessionId: 'unknown', message: 'not json' } });
		handle({ method: 'Target.attachedToTarget', params: {} });
		expect(sent).toEqual([]);
	});
});
