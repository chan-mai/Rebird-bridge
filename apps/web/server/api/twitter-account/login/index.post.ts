import { apiPaths, twitterAccountResponseSchema } from '@rebird/contracts';

export default defineEventHandler(async event => {
	const response = await callBridge(event, apiPaths.twitterLogin, twitterAccountResponseSchema, { method: 'POST' });
	setResponseStatus(event, 202);
	return response;
});
