import { vValidator } from '@hono/valibot-validator';
import { importTwitterSessionRequestSchema, twitterLoginInputSchema } from '@rebird/contracts';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { streamSSE } from 'hono/streaming';
import { parseTwitterCookieHeader } from '../entities/twitter-session-cookies.ts';
import { invalidRequestHook } from './validation.ts';

import type { TwitterAccount as TwitterAccountRecord } from '../entities/twitter-account.ts';
import type { TwitterAccountService } from '../services/twitter-account-service.ts';
import type { TwitterLoginEvent } from '../services/twitter-gateway.ts';
import type { SessionEnv } from './session.ts';
import type { ErrorResponse, TwitterAccount, TwitterAccountResponse } from '@rebird/contracts';

const noLogin = { error: { code: 'not_found', message: 'No Twitter sign-in is in progress' } } satisfies ErrorResponse;

export function createTwitterAccountRoutes(service: TwitterAccountService) {
	const respond = (userId: string): TwitterAccountResponse => {
		const account = service.get(userId);
		return { account: account === undefined ? null : toTwitterAccount(account), login: service.findLogin(userId)?.state() ?? null };
	};

	return new Hono<SessionEnv>()
		.get('/', c => c.json(respond(c.var.userId)))
		.delete('/', async c => {
			await service.signOut(c.var.userId);
			return c.body(null, 204);
		})
		.post('/session', vValidator('json', importTwitterSessionRequestSchema, invalidRequestHook), async c => {
			const cookies = parseTwitterCookieHeader(c.req.valid('json').cookie);
			if (cookies === null) {
				throw new HTTPException(400, { message: 'The cookie must contain auth_token, ct0 and twid' });
			}
			await service.importSession(c.var.userId, cookies);
			return c.json(respond(c.var.userId));
		})
		.post('/login', c => {
			service.startLogin(c.var.userId);
			return c.json(respond(c.var.userId), 202);
		})
		.delete('/login', async c => {
			await service.findLogin(c.var.userId)?.cancel();
			return c.body(null, 204);
		})
		.post('/login/input', vValidator('json', twitterLoginInputSchema, invalidRequestHook), async c => {
			const login = service.findLogin(c.var.userId);
			if (login === undefined) return c.json(noLogin, 404);
			await login.input(c.req.valid('json'));
			return c.body(null, 204);
		})
		.get('/login/events', c => {
			const login = service.findLogin(c.var.userId);
			if (login === undefined) return c.json(noLogin, 404);
			return streamSSE(c, async stream => {
				let writingFrame = false;
				let unsubscribe = () => {};
				const finished = new Promise<void>(resolve => {
					stream.onAbort(resolve);
					const send = (event: TwitterLoginEvent) => {
						if (event.type === 'frame') {
							// 送信待ち中のフレーム破棄
							if (writingFrame) return;
							writingFrame = true;
							void stream.writeSSE({ event: 'frame', data: JSON.stringify(event.frame) }).finally(() => {
								writingFrame = false;
							});
							return;
						}
						void stream.writeSSE({ event: 'state', data: JSON.stringify(event.state) }).then(() => {
							if (event.state.status !== 'waiting' && event.state.status !== 'verifying') resolve();
						});
					};
					unsubscribe = login.subscribe(send);
				});
				await finished;
				unsubscribe();
			});
		});
}

function toTwitterAccount(account: TwitterAccountRecord): TwitterAccount {
	return {
		status: account.status,
		twitterUserId: account.twitterUserId,
		screenName: account.screenName,
		lastError: account.lastError,
		updatedAt: account.updatedAt.toString(),
	};
}
