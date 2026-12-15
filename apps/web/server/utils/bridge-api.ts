import { errorResponseSchema } from '@rebird/contracts';
import * as v from 'valibot';

import type { ErrorResponse } from '@rebird/contracts';
import type { H3Event } from 'h3';

type BridgeRequest = {
	method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
	body?: unknown;
};

export async function callBridge<TSchema extends v.GenericSchema>(
	event: H3Event,
	path: string,
	schema: TSchema,
	request: BridgeRequest = {},
): Promise<v.InferOutput<TSchema>> {
	const parsed = v.safeParse(schema, await sendToBridge(event, path, request));
	if (!parsed.success) {
		throw bridgeError('Bridge server returned an unexpected response');
	}
	return parsed.output;
}

export async function callBridgeWithoutContent(event: H3Event, path: string, request: BridgeRequest = {}): Promise<null> {
	await sendToBridge(event, path, request);
	setResponseStatus(event, 204);
	return null;
}

// 内部APIはOrigin付き要求を拒否, Cookieのみ転送
export function bridgeSessionHeaders(event: H3Event): Record<string, string> {
	const cookie = getRequestHeader(event, 'cookie');
	return cookie === undefined ? {} : { cookie };
}

// セッション延長時のCookie更新
export function relaySetCookie(event: H3Event, headers: Headers): void {
	for (const cookie of headers.getSetCookie()) {
		appendResponseHeader(event, 'set-cookie', cookie);
	}
}

async function sendToBridge(event: H3Event, path: string, request: BridgeRequest): Promise<unknown> {
	const { bridgeInternalUrl } = useRuntimeConfig(event);
	let response: Awaited<ReturnType<typeof $fetch.raw<unknown>>>;
	try {
		response = await $fetch.raw<unknown>(path, {
			baseURL: bridgeInternalUrl,
			method: request.method ?? 'GET',
			headers: bridgeSessionHeaders(event),
			ignoreResponseError: true,
			...(request.body === undefined ? {} : { body: request.body }),
		});
	} catch (error) {
		console.error('Failed to reach the bridge server:', error);
		throw bridgeError('Bridge server is unavailable');
	}
	relaySetCookie(event, response.headers);
	if (!response.ok) {
		const body = v.safeParse(errorResponseSchema, response._data);
		throw body.success ? createError({ statusCode: response.status, data: body.output }) : bridgeError('Bridge server returned an error');
	}
	return response._data;
}

function bridgeError(message: string) {
	return createError({ statusCode: 502, data: { error: { code: 'internal_error', message } } satisfies ErrorResponse });
}
