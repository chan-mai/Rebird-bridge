import { activityResponseSchema, apiPaths } from '@rebird/contracts';

export default defineEventHandler(event => callBridge(event, apiPaths.activity, activityResponseSchema));
