import { apiPaths } from '@rebird/contracts';

export default defineEventHandler(event => callBridgeWithoutContent(event, apiPaths.twitterLogin, { method: 'DELETE' }));
