import { apiPaths, twitterAccountResponseSchema } from '@rebird/contracts';

export default defineEventHandler(event => callBridge(event, apiPaths.twitterAccount, twitterAccountResponseSchema));
