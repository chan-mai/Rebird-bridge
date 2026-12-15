import { createMiddleware } from 'hono/factory';

import type { ErrorResponse } from '@rebird/contracts';

export type AuthenticatedSession = { userId: string; setCookie: string[] };

// BFF転送のCookieによるセッション検証
export type Authenticator = (headers: Headers) => Promise<AuthenticatedSession | null>;

export type SessionEnv = { Variables: { userId: string } };

export function requireSession(authenticate: Authenticator) {
	return createMiddleware<SessionEnv>(async (c, next) => {
		const session = await authenticate(c.req.raw.headers);
		if (session === null) {
			return c.json({ error: { code: 'unauthorized', message: 'Sign in required' } } satisfies ErrorResponse, 401);
		}
		c.set('userId', session.userId);
		await next();
		// セッション延長時のCookie更新
		for (const cookie of session.setCookie) {
			c.header('set-cookie', cookie, { append: true });
		}
	});
}
