import type { subscriptions } from '../db/schema.ts';
import type { ProxyActor } from './proxy-actor.ts';

export type Subscription = typeof subscriptions.$inferSelect;
export type SubscriptionWithProxyActor = Subscription & { proxyActor: ProxyActor };
