import { apiPaths, fediverseAccountResponseSchema, linkFediverseAccountRequestSchema } from '@rebird/contracts';

export default defineEventHandler(async event => {
	const body = await readBodyWith(event, linkFediverseAccountRequestSchema);
	return callBridge(event, apiPaths.fediverseAccount, fediverseAccountResponseSchema, { method: 'PUT', body });
});
