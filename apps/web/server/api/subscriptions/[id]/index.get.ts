import { apiPaths, subscriptionDetailSchema } from '@rebird/contracts';

export default defineEventHandler(event => callBridge(event, apiPaths.subscription(requireRouteId(event)), subscriptionDetailSchema));
