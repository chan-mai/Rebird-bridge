import { federation as fedifyMiddleware } from '@fedify/hono';
import { getLogger } from '@logtape/logtape';
import { apiPaths } from '@rebird/contracts';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { TwitterClientError } from './clients/twitter/errors.ts';
import { twitterProfileUrl } from './entities/proxy-actor.ts';
import { paths } from './federation/federation.ts';
import { createActivityRoutes } from './routes/activity.ts';
import { createFediverseAccountRoutes } from './routes/fediverse-account.ts';
import { allowedHosts, rejectBrowserRequests } from './routes/request-guards.ts';
import { requireSession } from './routes/session.ts';
import { createSubscriptionRoutes } from './routes/subscriptions.ts';
import { createTwitterAccountRoutes } from './routes/twitter-account.ts';
import { ServiceError } from './services/errors.ts';

import type { Config } from './config.ts';
import type { BridgeFederation } from './federation/federation.ts';
import type { ProxyActorRepository } from './repositories/proxy-actor-repository.ts';
import type { TwitterActionRepository } from './repositories/twitter-action-repository.ts';
import type { Authenticator, SessionEnv } from './routes/session.ts';
import type { SubscriptionRoutesDependencies } from './routes/subscriptions.ts';
import type { ServiceErrorCode } from './services/errors.ts';
import type { FediverseAccountService } from './services/fediverse-account-service.ts';
import type { TwitterAccountService } from './services/twitter-account-service.ts';
import type { ErrorResponse } from '@rebird/contracts';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

const logger = getLogger(['rebird', 'http']);

export type PublicAppDependencies = {
	proxyActors: Pick<ProxyActorRepository, 'findById'>;
};

export function createPublicApp(federation: BridgeFederation, deps: PublicAppDependencies): Hono {
	return new Hono()
		.get(paths.profile, c => {
			const proxyActor = deps.proxyActors.findById(c.req.param('identifier'));
			if (proxyActor === undefined) return c.notFound();
			return c.redirect(twitterProfileUrl(proxyActor.twitterUserId).href, 302);
		})
		.use(fedifyMiddleware(federation, () => undefined));
}

export type InternalAppDependencies = SubscriptionRoutesDependencies & {
	handleAuth: (request: Request) => Promise<Response>;
	authenticate: Authenticator;
	fediverseAccounts: FediverseAccountService;
	twitterAccounts: TwitterAccountService;
	twitterActions: Pick<TwitterActionRepository, 'listRecentByUser'>;
	config: Pick<Config, 'internalAllowedHosts'>;
};

const statusByServiceError: Record<ServiceErrorCode, ContentfulStatusCode> = {
	not_found: 404,
	conflict: 409,
	invalid_state: 409,
	verification_failed: 400,
	too_many_requests: 429,
	fediverse_lookup_failed: 422,
	twitter_unavailable: 502,
	twitter_session_invalid: 422,
};

export function createInternalApp(deps: InternalAppDependencies): Hono {
	const app = new Hono();
	app.use(allowedHosts(deps.config.internalAllowedHosts));
	// Origin検証はBetter Auth側
	app.on(['GET', 'POST'], `${apiPaths.auth}/*`, c => deps.handleAuth(c.req.raw));

	const api = new Hono<SessionEnv>()
		.use(rejectBrowserRequests())
		.use(requireSession(deps.authenticate))
		.route(apiPaths.fediverseAccount, createFediverseAccountRoutes(deps.fediverseAccounts))
		.route(apiPaths.twitterAccount, createTwitterAccountRoutes(deps.twitterAccounts))
		.route(apiPaths.subscriptions, createSubscriptionRoutes(deps))
		.route(apiPaths.activity, createActivityRoutes(deps.twitterActions));
	app.route('/', api);

	app.notFound(c => c.json({ error: { code: 'not_found', message: 'Not found' } } satisfies ErrorResponse, 404));
	app.onError((error, c) => {
		if (error instanceof ServiceError) {
			return c.json({ error: { code: error.code, message: error.message } } satisfies ErrorResponse, statusByServiceError[error.code]);
		}
		// 不正なJSON本文等のHono検出分
		if (error instanceof HTTPException && error.status < 500) {
			return c.json({ error: { code: 'invalid_request', message: error.message } } satisfies ErrorResponse, error.status);
		}
		if (error instanceof TwitterClientError) {
			logger.warn('Twitter request failed in internal API: {kind}: {message}', { kind: error.kind, message: error.message });
			return c.json({ error: { code: 'twitter_unavailable', message: `Twitter error: ${error.kind}` } } satisfies ErrorResponse, 502);
		}
		logger.error('Unhandled error in internal API: {error}', { error });
		return c.json({ error: { code: 'internal_error', message: 'Internal server error' } } satisfies ErrorResponse, 500);
	});
	return app;
}
