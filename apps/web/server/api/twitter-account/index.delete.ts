import { apiPaths } from '@rebird/contracts';

export default defineEventHandler(event => callBridgeWithoutContent(event, apiPaths.twitterAccount, { method: 'DELETE' }));
