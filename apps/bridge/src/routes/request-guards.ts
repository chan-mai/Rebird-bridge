import { createMiddleware } from 'hono/factory';

import type { ErrorResponse } from '@rebird/contracts';

const forbidden = (message: string): ErrorResponse => ({ error: { code: 'invalid_request', message } });

// DNS rebinding対策
export function allowedHosts(hostnames: readonly string[]) {
	const allowed = new Set(hostnames);
	return createMiddleware(async (c, next) => {
		// !NOTE: Node.jsのアダプタはHostヘッダーからURLを生成するため
		if (!allowed.has(new URL(c.req.url).hostname.toLowerCase())) {
			return c.json(forbidden('Host is not allowed'), 403);
		}
		await next();
	});
}

// 呼び出し元はBFFサーバのみ
export function rejectBrowserRequests() {
	return createMiddleware(async (c, next) => {
		if (c.req.header('origin') !== undefined || c.req.header('sec-fetch-site') !== undefined) {
			return c.json(forbidden('Browser requests are not accepted'), 403);
		}
		await next();
	});
}
