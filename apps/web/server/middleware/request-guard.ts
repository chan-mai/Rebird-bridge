import type { ErrorResponse } from '@rebird/contracts';

const safeMethods = new Set(['GET', 'HEAD']);

// 管理操作クロスオリジン要求/DNS-rebinding対策
export default defineEventHandler(event => {
	if (!event.path.startsWith('/api/')) return;

	const allowedHosts = useRuntimeConfig(event)
		.allowedHosts.split(',')
		.map(host => host.trim().toLowerCase());
	const requestUrl = getRequestURL(event);
	if (!allowedHosts.includes(requestUrl.hostname.toLowerCase())) {
		throw forbidden('Host is not allowed');
	}

	const fetchSite = getRequestHeader(event, 'sec-fetch-site');
	if (fetchSite !== undefined && fetchSite !== 'same-origin' && fetchSite !== 'none') {
		throw forbidden('Cross-site requests are not accepted');
	}
	if (!safeMethods.has(event.method)) {
		const origin = getRequestHeader(event, 'origin');
		if (origin === undefined || origin !== requestUrl.origin) {
			throw forbidden('Origin does not match');
		}
	}
});

function forbidden(message: string) {
	return createError({ statusCode: 403, data: { error: { code: 'invalid_request', message } } satisfies ErrorResponse });
}
