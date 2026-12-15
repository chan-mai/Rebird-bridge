import { apiPaths, fediverseAccountResponseSchema, forwardingRequestSchema } from '@rebird/contracts';

export default defineEventHandler(async event => {
	const body = await readBodyWith(event, forwardingRequestSchema);
	return callBridge(event, apiPaths.fediverseAccountForwarding, fediverseAccountResponseSchema, { method: 'PUT', body });
});
