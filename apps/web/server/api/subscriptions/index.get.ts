import { apiPaths, subscriptionListResponseSchema } from '@rebird/contracts';

export default defineEventHandler(event => callBridge(event, apiPaths.subscriptions, subscriptionListResponseSchema));
