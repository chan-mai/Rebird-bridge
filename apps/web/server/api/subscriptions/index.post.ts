import { apiPaths, createSubscriptionRequestSchema, subscriptionDetailSchema } from '@rebird/contracts';

export default defineEventHandler(async event => {
	const body = await readBodyWith(event, createSubscriptionRequestSchema);
	const detail = await callBridge(event, apiPaths.subscriptions, subscriptionDetailSchema, { method: 'POST', body });
	setResponseStatus(event, 201);
	return detail;
});
