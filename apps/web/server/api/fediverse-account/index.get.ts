import { apiPaths, fediverseAccountResponseSchema } from '@rebird/contracts';

export default defineEventHandler(event => callBridge(event, apiPaths.fediverseAccount, fediverseAccountResponseSchema));
