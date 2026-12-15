import { apiPaths } from '@rebird/contracts';

export default defineEventHandler(event =>
	callBridgeWithoutContent(event, apiPaths.subscription(requireRouteId(event)), { method: 'DELETE' }),
);
