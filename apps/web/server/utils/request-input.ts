import * as v from 'valibot';

import type { ErrorResponse } from '@rebird/contracts';
import type { H3Event } from 'h3';

export async function readBodyWith<TSchema extends v.GenericSchema>(event: H3Event, schema: TSchema): Promise<v.InferOutput<TSchema>> {
	const parsed = v.safeParse(schema, await readBody<unknown>(event));
	if (!parsed.success) {
		throw invalidRequest(v.summarize(parsed.issues));
	}
	return parsed.output;
}

export function requireRouteId(event: H3Event): string {
	const id = getRouterParam(event, 'id');
	if (id === undefined || id === '') {
		throw invalidRequest('ID is required');
	}
	return id;
}

function invalidRequest(message: string) {
	return createError({ statusCode: 400, data: { error: { code: 'invalid_request', message } } satisfies ErrorResponse });
}
