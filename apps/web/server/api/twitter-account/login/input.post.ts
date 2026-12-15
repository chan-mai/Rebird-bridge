import { apiPaths, twitterLoginInputSchema } from '@rebird/contracts';

export default defineEventHandler(async event => {
	const body = await readBodyWith(event, twitterLoginInputSchema);
	return callBridgeWithoutContent(event, apiPaths.twitterLoginInput, { method: 'POST', body });
});
