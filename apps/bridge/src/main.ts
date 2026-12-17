import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SqliteKvStore, SqliteMessageQueue } from '@fedify/sqlite';
import { serve } from '@hono/node-server';
import { configure, getConsoleSink, getLogger } from '@logtape/logtape';
import { createInternalApp, createPublicApp } from './app.ts';
import { createAuth } from './auth/auth.ts';
import { FxTwitterClient } from './clients/fxtwitter/fxtwitter-client.ts';
import { TwitterBrowserPool } from './clients/twitter/browser-pool.ts';
import { TwitterLoginManager } from './clients/twitter/login-manager.ts';
import { GraphqlOperationCatalog, isWebAppScriptUrl } from './clients/twitter/operation-catalog.ts';
import { TwitterWebClient } from './clients/twitter/web-client.ts';
import { loadConfig } from './config.ts';
import { openDatabase } from './db/client.ts';
import { createBridgeFederation } from './federation/federation.ts';
import { FedifyGateway } from './federation/gateway.ts';
import { registerInboxListeners } from './federation/inbox.ts';
import { MediaDownloader } from './federation/media-downloader.ts';
import { DeferredTwitterPostRepository } from './repositories/deferred-twitter-post-repository.ts';
import { FediverseAccountRepository } from './repositories/fediverse-account-repository.ts';
import { FollowerRepository } from './repositories/follower-repository.ts';
import { MirroredLikeRepository } from './repositories/mirrored-like-repository.ts';
import { MirroredPostRepository } from './repositories/mirrored-post-repository.ts';
import { MirroredRepostRepository } from './repositories/mirrored-repost-repository.ts';
import { ProxyActorRepository } from './repositories/proxy-actor-repository.ts';
import { RecoveryPhraseRepository } from './repositories/recovery-phrase-repository.ts';
import { SubscriptionRepository } from './repositories/subscription-repository.ts';
import { TwitterAccountRepository } from './repositories/twitter-account-repository.ts';
import { TwitterActionRepository } from './repositories/twitter-action-repository.ts';
import { FediverseAccountService } from './services/fediverse-account-service.ts';
import { FediverseToTwitterService } from './services/fediverse-to-twitter-service.ts';
import { MirroredPostDeletionService } from './services/mirrored-post-deletion-service.ts';
import { ProxyActorFollowService } from './services/proxy-actor-follow-service.ts';
import { ProxyActorService } from './services/proxy-actor-service.ts';
import { ReferencedPostService } from './services/referenced-post-service.ts';
import { SubscriptionService } from './services/subscription-service.ts';
import { TwitterAccountService } from './services/twitter-account-service.ts';
import { TwitterEngagementService } from './services/twitter-engagement-service.ts';
import { TwitterToFediverseService } from './services/twitter-to-fediverse-service.ts';

import type { Authenticator } from './routes/session.ts';
import type { ServerType } from '@hono/node-server';

await configure({
	sinks: { console: getConsoleSink() },
	loggers: [
		{ category: ['rebird'], sinks: ['console'], lowestLevel: 'info' },
		{ category: ['fedify'], sinks: ['console'], lowestLevel: 'warning' },
		{ category: ['logtape', 'meta'], sinks: ['console'], lowestLevel: 'warning' },
	],
	contextLocalStorage: new AsyncLocalStorage(),
});
const logger = getLogger(['rebird']);

const config = loadConfig(process.env);
const loginTimeout = Temporal.Duration.from({ minutes: 15 });
const scriptFetchTimeout = Temporal.Duration.from({ seconds: 30 });

// 署名鍵, ブラウザプロファイル, WALファイル含め所有者のみ読み書き可
process.umask(0o077);
mkdirSync(config.dataDir, { recursive: true });
const database = openDatabase(join(config.dataDir, 'bridge.sqlite'));
const fedifyDb = new DatabaseSync(join(config.dataDir, 'fedify.sqlite'));
const now = () => Temporal.Now.instant();

const recoveryPhrases = new RecoveryPhraseRepository(database.db);
const fediverseAccountRepository = new FediverseAccountRepository(database.db);
const twitterAccountRepository = new TwitterAccountRepository(database.db);
const proxyActors = new ProxyActorRepository(database.db);
const followers = new FollowerRepository(database.db);
const subscriptionRepository = new SubscriptionRepository(database.db);
const mirroredPosts = new MirroredPostRepository(database.db);
const mirroredLikes = new MirroredLikeRepository(database.db);
const mirroredReposts = new MirroredRepostRepository(database.db);
const deferredTwitterPosts = new DeferredTwitterPostRepository(database.db);
const twitterActions = new TwitterActionRepository(database.db);

const auth = createAuth({ db: database.db, config, recoveryPhrases, now });
const authenticate: Authenticator = async headers => {
	const { headers: responseHeaders, response } = await auth.api.getSession({ headers, returnHeaders: true });
	if (response === null) return null;
	return { userId: response.user.id, setCookie: responseHeaders.getSetCookie() };
};

const pool = new TwitterBrowserPool({
	profilesDir: join(config.dataDir, 'twitter-profiles'),
	headless: config.twitter.browserHeadless,
	idleTimeout: config.twitter.browserIdleTimeout,
});
const catalog = new GraphqlOperationCatalog(async url => {
	if (!isWebAppScriptUrl(url)) throw new Error(`Refusing to fetch script: ${url}`);
	const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(scriptFetchTimeout.total('milliseconds')) });
	if (!response.ok) throw new Error(`Script fetch failed with HTTP ${response.status}: ${url}`);
	return response.text();
});
const twitter = new TwitterWebClient({ pool, catalog });
const logins = new TwitterLoginManager({ pool, timeout: loginTimeout });

const publicTwitter = new FxTwitterClient();
const proxyActorService = new ProxyActorService({ proxyActors, publicTwitter, now });

const { federation, inboxListeners } = createBridgeFederation({
	kv: new SqliteKvStore(fedifyDb),
	queue: new SqliteMessageQueue(fedifyDb),
	origin: config.publicOrigin,
	proxyActors,
	followers,
	mirroredPosts,
	proxyActorLookup: proxyActorService,
});
const fediverse = new FedifyGateway(federation, config.publicOrigin, followers);
const references = new ReferencedPostService({
	mirroredPosts,
	twitterActions,
	proxyActorLookup: proxyActorService,
	fediverse,
	now,
});

const fediverseAccounts = new FediverseAccountService({
	fediverseAccounts: fediverseAccountRepository,
	followers,
	proxyActors,
	fediverse,
	now,
});
const twitterAccounts = new TwitterAccountService({
	twitterAccounts: twitterAccountRepository,
	fediverseAccounts: fediverseAccountRepository,
	twitter,
	logins,
	now,
});
const subscriptions = new SubscriptionService({
	subscriptions: subscriptionRepository,
	proxyActors,
	followers,
	mirroredPosts,
	fediverseAccounts: fediverseAccountRepository,
	twitterAccounts: twitterAccountRepository,
	twitter,
	publicTwitter,
	fediverse,
	now,
});
const fediverseToTwitter = new FediverseToTwitterService({
	fediverseAccounts: fediverseAccountRepository,
	twitterAccounts: twitterAccountRepository,
	twitterActions,
	mirroredPosts,
	proxyActors,
	twitter,
	media: new MediaDownloader(config.publicOrigin),
	now,
});
const mirroredPostDeletions = new MirroredPostDeletionService({
	mirroredPosts,
	followers,
	proxyActors,
	publicTwitter,
	fediverse,
	now,
});
const twitterToFediverse = new TwitterToFediverseService({
	proxyActors,
	subscriptions: subscriptionRepository,
	mirroredPosts,
	mirroredReposts,
	deferredTwitterPosts,
	twitterActions,
	twitterAccounts: twitterAccountRepository,
	fediverseAccounts: fediverseAccountRepository,
	followers,
	references,
	twitter,
	publicTwitter,
	fediverse,
	deletions: mirroredPostDeletions,
	now,
});
const twitterEngagements = new TwitterEngagementService({
	twitterActions,
	twitterAccounts: twitterAccountRepository,
	fediverseAccounts: fediverseAccountRepository,
	proxyActors,
	mirroredPosts,
	mirroredLikes,
	mirroredReposts,
	followers,
	proxyActorLookup: proxyActorService,
	references,
	twitter,
	fediverse,
	deletions: mirroredPostDeletions,
	now,
});
const proxyActorFollows = new ProxyActorFollowService({
	proxyActors,
	subscriptions: subscriptionRepository,
	followers,
	fediverseAccounts: fediverseAccountRepository,
	fediverse,
	webOrigin: config.webOrigin,
	now,
});
registerInboxListeners(inboxListeners, {
	followers,
	proxyActorFollows,
	fediverseAccounts,
	fediverseToTwitter,
});

const interrupted = fediverseToTwitter.recoverInterrupted();
if (interrupted > 0) {
	logger.warn('Marked {count} interrupted Twitter actions as unknown', { count: interrupted });
}

const shutdown = new AbortController();
const queue = federation.startQueue(undefined, { signal: shutdown.signal });

const publicServer = serve({ fetch: createPublicApp(federation, { proxyActors }).fetch, ...config.publicListen });
const internalServer = serve({
	fetch: createInternalApp({
		handleAuth: request => auth.handler(request),
		authenticate,
		fediverseAccounts,
		twitterAccounts,
		subscriptions,
		describeProxyActor: proxyActor => fediverse.describeProxyActor(proxyActor),
		handleHost: () => fediverse.handleHost(),
		twitterActions,
		config,
	}).fetch,
	...config.internalListen,
});
logger.info('Public ActivityPub server listening on {hostname}:{port}', config.publicListen);
logger.info('Internal API server listening on {hostname}:{port}', config.internalListen);

let pollTimer: NodeJS.Timeout | undefined;
let runningPoll: Promise<void> | undefined;
const pollTwitter = async () => {
	try {
		await twitterToFediverse.pollAll();
	} catch (error) {
		logger.error('Twitter polling failed: {error}', { error });
	}
	try {
		await twitterEngagements.pollIfDue();
	} catch (error) {
		logger.error('Polling replies and likes failed: {error}', { error });
	}
	if (!shutdown.signal.aborted) {
		pollTimer = setTimeout(startPoll, config.twitter.pollInterval.total('milliseconds'));
	}
};
const startPoll = () => {
	runningPoll = pollTwitter();
};
pollTimer = setTimeout(startPoll, 0);

const closeServer = (server: ServerType) => new Promise<void>(resolve => server.close(() => resolve()));

const stop = async () => {
	if (shutdown.signal.aborted) return;
	logger.info('Shutting down');
	shutdown.abort();
	clearTimeout(pollTimer);
	await logins.cancelAll();
	await Promise.all([closeServer(publicServer), closeServer(internalServer), runningPoll]);
	await pool.closeAll();
	await queue.catch((error: unknown) => logger.error('Message queue stopped with an error: {error}', { error }));
	database.close();
	fedifyDb.close();
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
