import { apiPaths, importTwitterSessionRequestSchema, twitterAccountResponseSchema } from '@rebird/contracts';

export default defineEventHandler(async event => {
	const body = await readBodyWith(event, importTwitterSessionRequestSchema);
	return callBridge(event, apiPaths.twitterSession, twitterAccountResponseSchema, { method: 'POST', body });
});
