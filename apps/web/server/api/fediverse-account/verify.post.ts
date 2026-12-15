import { apiPaths, fediverseAccountResponseSchema, verifyFediverseAccountRequestSchema } from '@rebird/contracts';

export default defineEventHandler(async event => {
	const body = await readBodyWith(event, verifyFediverseAccountRequestSchema);
	return callBridge(event, apiPaths.fediverseAccountVerify, fediverseAccountResponseSchema, { method: 'POST', body });
});
