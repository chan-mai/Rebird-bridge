import { apiPaths, fediverseAccountResponseSchema } from '@rebird/contracts';

export default defineEventHandler(event =>
	callBridge(event, apiPaths.fediverseAccountResend, fediverseAccountResponseSchema, { method: 'POST' }),
);
