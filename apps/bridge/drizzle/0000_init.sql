CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`account_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`access_token` text,
	`refresh_token` text,
	`id_token` text,
	`access_token_expires_at` integer,
	`refresh_token_expires_at` integer,
	`scope` text,
	`password` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `accounts_user_idx` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE TABLE `actor_key_pairs` (
	`actor_identifier` text NOT NULL,
	`algorithm` text NOT NULL,
	`private_key_jwk` text NOT NULL,
	`public_key_jwk` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`actor_identifier`, `algorithm`)
);
--> statement-breakpoint
CREATE TABLE `fediverse_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`status` text NOT NULL,
	`actor_id` text NOT NULL,
	`handle` text NOT NULL,
	`inbox_url` text NOT NULL,
	`verification_code_hash` text,
	`verification_sent_at` integer,
	`verification_expires_at` integer,
	`verification_attempts` integer DEFAULT 0 NOT NULL,
	`verified_at` integer,
	`forward_posts` integer DEFAULT false NOT NULL,
	`forward_started_at` integer,
	`follow_state` text DEFAULT 'none' NOT NULL,
	`follow_activity_id` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `fediverse_accounts_user_id_unique` ON `fediverse_accounts` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `fediverse_accounts_follow_activity_id_unique` ON `fediverse_accounts` (`follow_activity_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `fediverse_accounts_verified_actor_idx` ON `fediverse_accounts` (`actor_id`) WHERE "fediverse_accounts"."status" = 'verified';--> statement-breakpoint
CREATE TABLE `followers` (
	`proxy_actor_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`inbox_url` text NOT NULL,
	`shared_inbox_url` text,
	`follow_activity_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`proxy_actor_id`, `actor_id`),
	FOREIGN KEY (`proxy_actor_id`) REFERENCES `proxy_actors`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `followers_actor_idx` ON `followers` (`actor_id`);--> statement-breakpoint
CREATE TABLE `mirrored_posts` (
	`id` text PRIMARY KEY NOT NULL,
	`proxy_actor_id` text NOT NULL,
	`twitter_post_id` text NOT NULL,
	`text` text NOT NULL,
	`status` text NOT NULL,
	`published_at` integer NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`proxy_actor_id`) REFERENCES `proxy_actors`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mirrored_posts_twitter_post_id_unique` ON `mirrored_posts` (`twitter_post_id`);--> statement-breakpoint
CREATE INDEX `mirrored_posts_proxy_actor_created_idx` ON `mirrored_posts` (`proxy_actor_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `mirrored_posts_status_idx` ON `mirrored_posts` (`status`);--> statement-breakpoint
CREATE TABLE `passkeys` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`name` text,
	`public_key` text NOT NULL,
	`credential_id` text NOT NULL,
	`counter` integer NOT NULL,
	`device_type` text NOT NULL,
	`backed_up` integer NOT NULL,
	`transports` text,
	`aaguid` text,
	`created_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `passkeys_credential_id_unique` ON `passkeys` (`credential_id`);--> statement-breakpoint
CREATE INDEX `passkeys_user_idx` ON `passkeys` (`user_id`);--> statement-breakpoint
CREATE TABLE `proxy_actors` (
	`id` text PRIMARY KEY NOT NULL,
	`twitter_user_id` text NOT NULL,
	`username` text NOT NULL,
	`sync_started_at` integer,
	`twitter_cursor` text,
	`last_polled_at` integer,
	`last_poll_error` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `proxy_actors_twitter_user_id_unique` ON `proxy_actors` (`twitter_user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `proxy_actors_username_unique` ON `proxy_actors` (`username`);--> statement-breakpoint
CREATE TABLE `recovery_phrases` (
	`user_id` text PRIMARY KEY NOT NULL,
	`phrase_hash` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recovery_phrases_phrase_hash_unique` ON `recovery_phrases` (`phrase_hash`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`token` text NOT NULL,
	`expires_at` integer NOT NULL,
	`ip_address` text,
	`user_agent` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_token_unique` ON `sessions` (`token`);--> statement-breakpoint
CREATE INDEX `sessions_user_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `subscriptions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`proxy_actor_id` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`proxy_actor_id`) REFERENCES `proxy_actors`(`id`) ON UPDATE no action ON DELETE restrict
);
--> statement-breakpoint
CREATE INDEX `subscriptions_proxy_actor_created_idx` ON `subscriptions` (`proxy_actor_id`,`created_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `subscriptions_user_proxy_actor_unique` ON `subscriptions` (`user_id`,`proxy_actor_id`);--> statement-breakpoint
CREATE TABLE `twitter_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`status` text NOT NULL,
	`twitter_user_id` text NOT NULL,
	`screen_name` text NOT NULL,
	`last_error` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `twitter_accounts_user_id_unique` ON `twitter_accounts` (`user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `twitter_accounts_twitter_user_id_unique` ON `twitter_accounts` (`twitter_user_id`);--> statement-breakpoint
CREATE TABLE `twitter_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`twitter_user_id` text NOT NULL,
	`fediverse_object_id` text NOT NULL,
	`target_twitter_post_id` text,
	`text` text,
	`result_twitter_post_id` text,
	`error` text,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `twitter_actions_fediverse_object_id_unique` ON `twitter_actions` (`fediverse_object_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `twitter_actions_result_twitter_post_id_unique` ON `twitter_actions` (`result_twitter_post_id`);--> statement-breakpoint
CREATE INDEX `twitter_actions_user_created_idx` ON `twitter_actions` (`user_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `twitter_actions_twitter_user_status_idx` ON `twitter_actions` (`twitter_user_id`,`status`);--> statement-breakpoint
CREATE INDEX `twitter_actions_like_target_idx` ON `twitter_actions` (`user_id`,`kind`,`target_twitter_post_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`email` text NOT NULL,
	`email_verified` integer DEFAULT false NOT NULL,
	`image` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`);--> statement-breakpoint
CREATE TABLE `verifications` (
	`id` text PRIMARY KEY NOT NULL,
	`identifier` text NOT NULL,
	`value` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `verifications_identifier_idx` ON `verifications` (`identifier`);