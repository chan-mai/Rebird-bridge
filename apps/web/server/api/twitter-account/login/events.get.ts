import { apiPaths } from '@rebird/contracts';

export default defineEventHandler(event => {
	const { bridgeInternalUrl } = useRuntimeConfig(event);
	const upstream = new AbortController();
	event.node.req.once('close', () => upstream.abort());
	return sendProxy(event, new URL(apiPaths.twitterLoginEvents, bridgeInternalUrl).toString(), {
		fetchOptions: { headers: { ...bridgeSessionHeaders(event), accept: 'text/event-stream' }, signal: upstream.signal },
	}).catch((error: unknown) => {
		// 利用者の切断による中断
		if (upstream.signal.aborted) return;
		throw error;
	});
});
