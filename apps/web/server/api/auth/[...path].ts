import { apiPaths } from '@rebird/contracts';

import type { ErrorResponse } from '@rebird/contracts';

// 転送対象はBetter Auth参照分のみ
const forwardedHeaders = ['accept', 'content-type', 'cookie', 'origin', 'referer', 'user-agent'] as const;

export default defineEventHandler(async event => {
	const method = event.method;
	if (method !== 'GET' && method !== 'POST') {
		throw createError({
			statusCode: 405,
			data: { error: { code: 'invalid_request', message: 'Method not allowed' } } satisfies ErrorResponse,
		});
	}
	const { bridgeInternalUrl } = useRuntimeConfig(event);
	const target = new URL(`${apiPaths.auth}/${getRouterParam(event, 'path') ?? ''}`, bridgeInternalUrl);
	// ドットセグメントによる範囲外転送防止
	if (!target.pathname.startsWith(`${apiPaths.auth}/`)) {
		throw createError({ statusCode: 404, data: { error: { code: 'not_found', message: 'Not found' } } satisfies ErrorResponse });
	}
	target.search = getRequestURL(event).search;

	const headers: Record<string, string> = {};
	for (const name of forwardedHeaders) {
		const value = getRequestHeader(event, name);
		if (value !== undefined) headers[name] = value;
	}
	// 利用者指定のX-Forwarded-Forは不採用
	const clientIp = getRequestIP(event);
	if (clientIp !== undefined) headers['x-forwarded-for'] = clientIp;

	const body = method === 'POST' ? await readRawBody(event, false) : undefined;
	return sendProxy(event, target.toString(), {
		fetchOptions: { method, headers, ...(body === undefined ? {} : { body: new Uint8Array(body) }) },
	});
});
