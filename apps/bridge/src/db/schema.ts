import { sql } from 'drizzle-orm';
import { customType, index, integer, primaryKey, sqliteTable, text, unique, uniqueIndex } from 'drizzle-orm/sqlite-core';

const instant = customType<{ data: Temporal.Instant; driverData: number }>({
	dataType: () => 'integer',
	// UNIXエポックからのミリ秒で保存
	toDriver: value => value.epochMilliseconds,
	fromDriver: value => Temporal.Instant.fromEpochMilliseconds(value),
});

const createdAt = () =>
	instant('created_at')
		.notNull()
		.default(sql`(unixepoch('subsec') * 1000)`);

// Better Auth管理分, Date受け渡し
const authTimestamp = (name: string) => integer(name, { mode: 'timestamp_ms' });

export const users = sqliteTable('users', {
	id: text('id').primaryKey(),
	name: text('name').notNull(),
	email: text('email').notNull().unique(),
	emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
	image: text('image'),
	createdAt: authTimestamp('created_at').notNull(),
	updatedAt: authTimestamp('updated_at').notNull(),
});

export const sessions = sqliteTable(
	'sessions',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		token: text('token').notNull().unique(),
		expiresAt: authTimestamp('expires_at').notNull(),
		ipAddress: text('ip_address'),
		userAgent: text('user_agent'),
		createdAt: authTimestamp('created_at').notNull(),
		updatedAt: authTimestamp('updated_at').notNull(),
	},
	table => [index('sessions_user_idx').on(table.userId)],
);

export const accounts = sqliteTable(
	'accounts',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		accountId: text('account_id').notNull(),
		providerId: text('provider_id').notNull(),
		accessToken: text('access_token'),
		refreshToken: text('refresh_token'),
		idToken: text('id_token'),
		accessTokenExpiresAt: authTimestamp('access_token_expires_at'),
		refreshTokenExpiresAt: authTimestamp('refresh_token_expires_at'),
		scope: text('scope'),
		password: text('password'),
		createdAt: authTimestamp('created_at').notNull(),
		updatedAt: authTimestamp('updated_at').notNull(),
	},
	table => [index('accounts_user_idx').on(table.userId)],
);

export const verifications = sqliteTable(
	'verifications',
	{
		id: text('id').primaryKey(),
		identifier: text('identifier').notNull(),
		value: text('value').notNull(),
		expiresAt: authTimestamp('expires_at').notNull(),
		createdAt: authTimestamp('created_at').notNull(),
		updatedAt: authTimestamp('updated_at').notNull(),
	},
	table => [index('verifications_identifier_idx').on(table.identifier)],
);

export const passkeys = sqliteTable(
	'passkeys',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		name: text('name'),
		publicKey: text('public_key').notNull(),
		credentialID: text('credential_id').notNull().unique(),
		counter: integer('counter').notNull(),
		deviceType: text('device_type').notNull(),
		backedUp: integer('backed_up', { mode: 'boolean' }).notNull(),
		transports: text('transports'),
		aaguid: text('aaguid'),
		createdAt: authTimestamp('created_at'),
	},
	table => [index('passkeys_user_idx').on(table.userId)],
);

export const recoveryPhrases = sqliteTable('recovery_phrases', {
	userId: text('user_id')
		.primaryKey()
		.references(() => users.id, { onDelete: 'cascade' }),
	// フレーズのSHA-256
	phraseHash: text('phrase_hash').notNull().unique(),
	createdAt: createdAt(),
});

export const fediverseAccounts = sqliteTable(
	'fediverse_accounts',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.unique()
			.references(() => users.id, { onDelete: 'cascade' }),
		status: text('status', { enum: ['pending_verification', 'verified'] }).notNull(),
		actorId: text('actor_id').notNull(),
		handle: text('handle').notNull(),
		inboxUrl: text('inbox_url').notNull(),
		// 認証コードのSHA-256
		verificationCodeHash: text('verification_code_hash'),
		verificationSentAt: instant('verification_sent_at'),
		verificationExpiresAt: instant('verification_expires_at'),
		verificationAttempts: integer('verification_attempts').notNull().default(0),
		verifiedAt: instant('verified_at'),
		forwardPosts: integer('forward_posts', { mode: 'boolean' }).notNull().default(false),
		// 転送対象の投稿日時下限, 転送開始時に更新
		forwardStartedAt: instant('forward_started_at'),
		// システムアクタからのFollow
		followState: text('follow_state', { enum: ['none', 'requested', 'accepted', 'rejected'] })
			.notNull()
			.default('none'),
		followActivityId: text('follow_activity_id').unique(),
		createdAt: createdAt(),
	},
	// 他者の確認待ちによる紐付け妨害防止
	table => [
		uniqueIndex('fediverse_accounts_verified_actor_idx')
			.on(table.actorId)
			.where(sql`${table.status} = 'verified'`),
	],
);

export const twitterAccounts = sqliteTable('twitter_accounts', {
	// ブラウザプロファイルのディレクトリ名
	id: text('id').primaryKey(),
	userId: text('user_id')
		.notNull()
		.unique()
		.references(() => users.id, { onDelete: 'cascade' }),
	status: text('status', { enum: ['active', 'expired'] }).notNull(),
	twitterUserId: text('twitter_user_id').notNull().unique(),
	screenName: text('screen_name').notNull(),
	lastError: text('last_error'),
	createdAt: createdAt(),
	updatedAt: instant('updated_at').notNull(),
});

export const proxyActors = sqliteTable('proxy_actors', {
	id: text('id').primaryKey(),
	twitterUserId: text('twitter_user_id').notNull().unique(),
	username: text('username').notNull().unique(),
	// 同期対象の投稿日時下限, 購読者0人からの購読時に更新
	syncStartedAt: instant('sync_started_at'),
	// 処理済み最新のTwitter Post ID
	twitterCursor: text('twitter_cursor'),
	lastPolledAt: instant('last_polled_at'),
	lastPollError: text('last_poll_error'),
	// fxtwitter取得のプロフィール
	displayName: text('display_name'),
	bio: text('bio'),
	avatarUrl: text('avatar_url'),
	bannerUrl: text('banner_url'),
	twitterProtected: integer('twitter_protected', { mode: 'boolean' }).notNull().default(false),
	// フォロワーへ通知済みのActor表現リビジョン
	actorRevision: integer('actor_revision').notNull().default(0),
	createdAt: createdAt(),
});

// システムアクタ分も保持, 外部キーなし
export const actorKeyPairs = sqliteTable(
	'actor_key_pairs',
	{
		actorIdentifier: text('actor_identifier').notNull(),
		algorithm: text('algorithm', { enum: ['RSASSA-PKCS1-v1_5', 'Ed25519'] }).notNull(),
		privateKeyJwk: text('private_key_jwk').notNull(),
		publicKeyJwk: text('public_key_jwk').notNull(),
		createdAt: createdAt(),
	},
	table => [primaryKey({ columns: [table.actorIdentifier, table.algorithm] })],
);

export const followers = sqliteTable(
	'followers',
	{
		proxyActorId: text('proxy_actor_id')
			.notNull()
			.references(() => proxyActors.id, { onDelete: 'cascade' }),
		actorId: text('actor_id').notNull(),
		inboxUrl: text('inbox_url').notNull(),
		sharedInboxUrl: text('shared_inbox_url'),
		// 購読解除時のReject送信用
		followActivityId: text('follow_activity_id').notNull(),
		createdAt: createdAt(),
	},
	table => [primaryKey({ columns: [table.proxyActorId, table.actorId] }), index('followers_actor_idx').on(table.actorId)],
);

export const subscriptions = sqliteTable(
	'subscriptions',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		proxyActorId: text('proxy_actor_id')
			.notNull()
			.references(() => proxyActors.id, { onDelete: 'restrict' }),
		createdAt: createdAt(),
	},
	table => [
		unique('subscriptions_user_proxy_actor_unique').on(table.userId, table.proxyActorId),
		index('subscriptions_proxy_actor_created_idx').on(table.proxyActorId, table.createdAt),
	],
);

export const mirroredPosts = sqliteTable(
	'mirrored_posts',
	{
		id: text('id').primaryKey(),
		proxyActorId: text('proxy_actor_id')
			.notNull()
			.references(() => proxyActors.id, { onDelete: 'cascade' }),
		twitterPostId: text('twitter_post_id').notNull().unique(),
		text: text('text').notNull(),
		audience: text('audience', { enum: ['public', 'limited'] })
			.notNull()
			.default('public'),
		status: text('status', { enum: ['pending', 'delivered'] }).notNull(),
		publishedAt: instant('published_at').notNull(),
		// Bridge経由の投稿へのTwitter上の返信時のみ, 返信先Note
		replyToObjectId: text('reply_to_object_id'),
		replyToActorId: text('reply_to_actor_id'),
		replyToActorHandle: text('reply_to_actor_handle'),
		replyToInboxUrl: text('reply_to_inbox_url'),
		// Twitter上で不在を初回確認した時刻
		deletionSuspectedAt: instant('deletion_suspected_at'),
		// Twitter上の削除確定時刻
		deletedAt: instant('deleted_at'),
		deletionDeliveredAt: instant('deletion_delivered_at'),
		// fxtwitterでの最終存在確認時刻
		existenceCheckedAt: instant('existence_checked_at'),
		createdAt: createdAt(),
		updatedAt: instant('updated_at').notNull(),
	},
	table => [
		index('mirrored_posts_proxy_actor_created_idx').on(table.proxyActorId, table.createdAt),
		index('mirrored_posts_status_idx').on(table.status),
	],
);

// limited投稿の宛先, 取得時点の閲覧可能な購読者
export const mirroredPostRecipients = sqliteTable(
	'mirrored_post_recipients',
	{
		mirroredPostId: text('mirrored_post_id')
			.notNull()
			.references(() => mirroredPosts.id, { onDelete: 'cascade' }),
		actorId: text('actor_id').notNull(),
	},
	table => [primaryKey({ columns: [table.mirroredPostId, table.actorId] })],
);

// Create配送時点の配送先, Delete送信用に削除確認期間中のみ保持
export const mirroredPostDeliveryTargets = sqliteTable(
	'mirrored_post_delivery_targets',
	{
		mirroredPostId: text('mirrored_post_id')
			.notNull()
			.references(() => mirroredPosts.id, { onDelete: 'cascade' }),
		actorId: text('actor_id').notNull(),
		inboxUrl: text('inbox_url').notNull(),
		// limited投稿はnull, 個別inboxのみ使用
		sharedInboxUrl: text('shared_inbox_url'),
	},
	table => [primaryKey({ columns: [table.mirroredPostId, table.actorId] })],
);

export const twitterActions = sqliteTable(
	'twitter_actions',
	{
		id: text('id').primaryKey(),
		userId: text('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		kind: text('kind', { enum: ['post', 'reply', 'like'] }).notNull(),
		status: text('status', { enum: ['in_progress', 'succeeded', 'failed', 'unknown', 'undone'] }).notNull(),
		// 同期ループ検出用
		twitterUserId: text('twitter_user_id').notNull(),
		// 投稿と返信はNote ID, いいねはActivity ID
		fediverseObjectId: text('fediverse_object_id').notNull().unique(),
		// 返信先またはいいね対象
		targetTwitterPostId: text('target_twitter_post_id'),
		text: text('text'),
		resultTwitterPostId: text('result_twitter_post_id').unique(),
		// 返信のDelete受信時刻, 送信中の受信時は完了後に削除
		deleteRequestedAt: instant('delete_requested_at'),
		error: text('error'),
		createdAt: createdAt(),
		updatedAt: instant('updated_at').notNull(),
	},
	table => [
		index('twitter_actions_user_created_idx').on(table.userId, table.createdAt),
		index('twitter_actions_twitter_user_status_idx').on(table.twitterUserId, table.status),
		index('twitter_actions_like_target_idx').on(table.userId, table.kind, table.targetTwitterPostId),
	],
);

// Bridge経由の投稿へのTwitter上のいいね
export const mirroredLikes = sqliteTable(
	'mirrored_likes',
	{
		id: text('id').primaryKey(),
		proxyActorId: text('proxy_actor_id')
			.notNull()
			.references(() => proxyActors.id, { onDelete: 'cascade' }),
		twitterActionId: text('twitter_action_id')
			.notNull()
			.references(() => twitterActions.id, { onDelete: 'cascade' }),
		targetObjectId: text('target_object_id').notNull(),
		targetActorId: text('target_actor_id').notNull(),
		targetInboxUrl: text('target_inbox_url').notNull(),
		status: text('status', { enum: ['pending', 'delivered'] }).notNull(),
		// Twitter上のいいね取り消し検出時刻
		unlikedAt: instant('unliked_at'),
		undoDeliveredAt: instant('undo_delivered_at'),
		createdAt: createdAt(),
		updatedAt: instant('updated_at').notNull(),
	},
	table => [
		unique('mirrored_likes_proxy_actor_action_unique').on(table.proxyActorId, table.twitterActionId),
		index('mirrored_likes_status_idx').on(table.status),
	],
);
