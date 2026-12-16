import { vValidator } from '@hono/valibot-validator';
import { createSubscriptionRequestSchema } from '@rebird/contracts';
import { Hono } from 'hono';
import { invalidRequestHook } from './validation.ts';

import type { MirroredPost as MirroredPostRecord } from '../entities/mirrored-post.ts';
import type { ProxyActor } from '../entities/proxy-actor.ts';
import type { ProxyActorReference } from '../services/fediverse-gateway.ts';
import type {
	SubscriptionDetail as SubscriptionDetailRecord,
	SubscriptionService,
	SubscriptionView,
} from '../services/subscription-service.ts';
import type { SessionEnv } from './session.ts';
import type { MirroredPost, Subscription, SubscriptionDetail, SubscriptionListResponse } from '@rebird/contracts';

export type SubscriptionRoutesDependencies = {
	subscriptions: SubscriptionService;
	describeProxyActor: (proxyActor: ProxyActor) => ProxyActorReference;
	handleHost: () => string;
};

export function createSubscriptionRoutes(deps: SubscriptionRoutesDependencies) {
	const toSubscription = (subscription: SubscriptionView): Subscription => ({
		id: subscription.id,
		twitter: {
			userId: subscription.proxyActor.twitterUserId,
			screenName: subscription.proxyActor.username,
			avatarUrl: subscription.proxyActor.avatarUrl,
		},
		proxyActor: deps.describeProxyActor(subscription.proxyActor),
		following: subscription.following,
		createdAt: subscription.createdAt.toString(),
	});

	const toDetail = (detail: SubscriptionDetailRecord): SubscriptionDetail => ({
		...toSubscription(detail),
		sync: { lastPolledAt: detail.proxyActor.lastPolledAt?.toString() ?? null, lastError: detail.proxyActor.lastPollError },
		recentPosts: detail.recentPosts.map(toMirroredPost),
	});

	return new Hono<SessionEnv>()
		.get('/', c =>
			c.json({
				subscriptions: deps.subscriptions.list(c.var.userId).map(toSubscription),
				handleHost: deps.handleHost(),
			} satisfies SubscriptionListResponse),
		)
		.post('/', vValidator('json', createSubscriptionRequestSchema, invalidRequestHook), async c => {
			const subscription = await deps.subscriptions.add(c.var.userId, c.req.valid('json').screenName);
			return c.json(toDetail(deps.subscriptions.getDetail(c.var.userId, subscription.id)), 201);
		})
		.get('/:id', c => c.json(toDetail(deps.subscriptions.getDetail(c.var.userId, c.req.param('id')))))
		.delete('/:id', async c => {
			await deps.subscriptions.remove(c.var.userId, c.req.param('id'));
			return c.body(null, 204);
		});
}

function toMirroredPost(post: MirroredPostRecord): MirroredPost {
	return {
		id: post.id,
		twitterPostId: post.twitterPostId,
		text: post.text,
		// 編集後のUpdate待ちは配送待ち扱い
		status: post.status === 'pending' || post.status === 'update_pending' ? 'pending' : 'delivered',
		publishedAt: post.publishedAt.toString(),
	};
}
