import { apiPaths } from '@rebird/contracts';

export default defineEventHandler(event => callBridgeWithoutContent(event, apiPaths.fediverseAccount, { method: 'DELETE' }));
