import * as v from 'valibot';

// BFFとBridge内部APIで共通
export const apiPaths = {
	auth: '/api/auth',
	fediverseAccount: '/api/fediverse-account',
	fediverseAccountVerify: '/api/fediverse-account/verify',
	fediverseAccountResend: '/api/fediverse-account/resend',
	fediverseAccountForwarding: '/api/fediverse-account/forwarding',
	twitterAccount: '/api/twitter-account',
	twitterLogin: '/api/twitter-account/login',
	twitterLoginEvents: '/api/twitter-account/login/events',
	twitterLoginInput: '/api/twitter-account/login/input',
	twitterSession: '/api/twitter-account/session',
	subscriptions: '/api/subscriptions',
	subscription: (id: string) => `/api/subscriptions/${encodeURIComponent(id)}`,
	activity: '/api/activity',
} as const;

const timestampSchema = v.pipe(v.string(), v.isoTimestamp());

export const followStateSchema = v.picklist(['none', 'requested', 'accepted', 'rejected']);
export type FollowState = v.InferOutput<typeof followStateSchema>;

export const fediverseAccountSchema = v.object({
	status: v.picklist(['pending_verification', 'verified']),
	actorId: v.pipe(v.string(), v.url()),
	handle: v.string(),
	verification: v.nullable(
		v.object({
			expiresAt: timestampSchema,
			resendAvailableAt: timestampSchema,
		}),
	),
	verifiedAt: v.nullable(timestampSchema),
	forwardPosts: v.boolean(),
	followState: followStateSchema,
});
export type FediverseAccount = v.InferOutput<typeof fediverseAccountSchema>;

export const fediverseAccountResponseSchema = v.object({ account: v.nullable(fediverseAccountSchema) });
export type FediverseAccountResponse = v.InferOutput<typeof fediverseAccountResponseSchema>;

export const linkFediverseAccountRequestSchema = v.object({
	handle: v.pipe(v.string(), v.trim(), v.regex(/^@?[^@\s]+@[^@\s]+$/, 'Expected a handle such as @user@example.com'), v.maxLength(320)),
});
export type LinkFediverseAccountRequest = v.InferOutput<typeof linkFediverseAccountRequestSchema>;

export const verifyFediverseAccountRequestSchema = v.object({
	code: v.pipe(v.string(), v.trim(), v.regex(/^[0-9\s-]{1,20}$/, 'Expected the numeric verification code')),
});
export type VerifyFediverseAccountRequest = v.InferOutput<typeof verifyFediverseAccountRequestSchema>;

export const forwardingRequestSchema = v.object({ enabled: v.boolean() });
export type ForwardingRequest = v.InferOutput<typeof forwardingRequestSchema>;

export const twitterAccountSchema = v.object({
	status: v.picklist(['active', 'expired']),
	twitterUserId: v.string(),
	screenName: v.string(),
	lastError: v.nullable(v.string()),
	updatedAt: timestampSchema,
});
export type TwitterAccount = v.InferOutput<typeof twitterAccountSchema>;

export const twitterLoginStateSchema = v.variant('status', [
	v.object({ status: v.literal('waiting') }),
	v.object({ status: v.literal('verifying') }),
	v.object({ status: v.literal('completed') }),
	v.object({ status: v.literal('failed'), error: v.string() }),
	v.object({ status: v.literal('cancelled') }),
]);
export type TwitterLoginState = v.InferOutput<typeof twitterLoginStateSchema>;

export const twitterAccountResponseSchema = v.object({
	account: v.nullable(twitterAccountSchema),
	login: v.nullable(twitterLoginStateSchema),
});
export type TwitterAccountResponse = v.InferOutput<typeof twitterAccountResponseSchema>;

// SSEのframeイベント, JPEGのBase64
export const twitterLoginFrameSchema = v.object({
	data: v.string(),
	width: v.number(),
	height: v.number(),
});
export type TwitterLoginFrame = v.InferOutput<typeof twitterLoginFrameSchema>;

export const twitterLoginKeySchema = v.picklist([
	'Enter',
	'Backspace',
	'Delete',
	'Tab',
	'Escape',
	'ArrowLeft',
	'ArrowRight',
	'ArrowUp',
	'ArrowDown',
]);
export type TwitterLoginKey = v.InferOutput<typeof twitterLoginKeySchema>;

const coordinateSchema = v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(4096));

export const twitterLoginInputSchema = v.variant('type', [
	v.object({ type: v.literal('click'), x: coordinateSchema, y: coordinateSchema }),
	v.object({
		type: v.literal('scroll'),
		x: coordinateSchema,
		y: coordinateSchema,
		deltaY: v.pipe(v.number(), v.finite(), v.minValue(-5000), v.maxValue(5000)),
	}),
	v.object({ type: v.literal('text'), text: v.pipe(v.string(), v.minLength(1), v.maxLength(1000)) }),
	v.object({ type: v.literal('key'), key: twitterLoginKeySchema }),
]);
export type TwitterLoginInput = v.InferOutput<typeof twitterLoginInputSchema>;

// ブラウザの開発者ツールでコピーしたCookieヘッダ
export const importTwitterSessionRequestSchema = v.object({ cookie: v.pipe(v.string(), v.minLength(1), v.maxLength(8192)) });
export type ImportTwitterSessionRequest = v.InferOutput<typeof importTwitterSessionRequestSchema>;

export const proxyActorSchema = v.object({
	actorId: v.pipe(v.string(), v.url()),
	handle: v.string(),
});

export const subscriptionSchema = v.object({
	id: v.string(),
	twitter: v.object({ userId: v.string(), screenName: v.string(), avatarUrl: v.nullable(v.pipe(v.string(), v.url())) }),
	proxyActor: proxyActorSchema,
	// 紐付け済みFediverseアカウントがフォロー中か
	following: v.boolean(),
	createdAt: timestampSchema,
});
export type Subscription = v.InferOutput<typeof subscriptionSchema>;

export const mirroredPostSchema = v.object({
	id: v.string(),
	twitterPostId: v.string(),
	text: v.string(),
	status: v.picklist(['pending', 'delivered']),
	publishedAt: timestampSchema,
});
export type MirroredPost = v.InferOutput<typeof mirroredPostSchema>;

export const subscriptionDetailSchema = v.object({
	...subscriptionSchema.entries,
	sync: v.object({
		lastPolledAt: v.nullable(timestampSchema),
		lastError: v.nullable(v.string()),
	}),
	recentPosts: v.array(mirroredPostSchema),
});
export type SubscriptionDetail = v.InferOutput<typeof subscriptionDetailSchema>;

export const subscriptionListResponseSchema = v.object({
	subscriptions: v.array(subscriptionSchema),
	// Proxy Actorハンドルの@以降
	handleHost: v.string(),
});
export type SubscriptionListResponse = v.InferOutput<typeof subscriptionListResponseSchema>;

export const createSubscriptionRequestSchema = v.object({
	screenName: v.pipe(
		v.string(),
		v.trim(),
		v.regex(/^@?[A-Za-z0-9_]{1,15}$/, 'Expected a Twitter screen name such as @example'),
		v.transform(value => value.replace(/^@/, '')),
	),
});
export type CreateSubscriptionRequest = v.InferOutput<typeof createSubscriptionRequestSchema>;

export const twitterActionSchema = v.object({
	id: v.string(),
	kind: v.picklist(['post', 'reply', 'like', 'repost', 'edit']),
	status: v.picklist(['in_progress', 'succeeded', 'failed', 'unknown', 'undone']),
	fediverseObjectId: v.string(),
	targetTwitterPostId: v.nullable(v.string()),
	resultTwitterPostId: v.nullable(v.string()),
	text: v.nullable(v.string()),
	error: v.nullable(v.string()),
	createdAt: timestampSchema,
	updatedAt: timestampSchema,
});
export type TwitterAction = v.InferOutput<typeof twitterActionSchema>;

export const activityResponseSchema = v.object({ actions: v.array(twitterActionSchema) });
export type ActivityResponse = v.InferOutput<typeof activityResponseSchema>;

export const errorCodeSchema = v.picklist([
	'invalid_request',
	'unauthorized',
	'not_found',
	'conflict',
	'invalid_state',
	'verification_failed',
	'too_many_requests',
	'fediverse_lookup_failed',
	'twitter_unavailable',
	'twitter_session_invalid',
	'internal_error',
]);
export type ErrorCode = v.InferOutput<typeof errorCodeSchema>;

export const errorResponseSchema = v.object({
	error: v.object({
		code: errorCodeSchema,
		message: v.string(),
	}),
});
export type ErrorResponse = v.InferOutput<typeof errorResponseSchema>;
