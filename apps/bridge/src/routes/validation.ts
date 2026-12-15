import * as v from 'valibot';

import type { ErrorResponse } from '@rebird/contracts';
import type { Context } from 'hono';

export function invalidRequestHook<TSchema extends v.GenericSchema>(result: v.SafeParseResult<TSchema>, c: Context) {
	if (!result.success) {
		return c.json({ error: { code: 'invalid_request', message: v.summarize(result.issues) } } satisfies ErrorResponse, 400);
	}
	return undefined;
}
