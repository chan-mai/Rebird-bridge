CREATE TABLE `mirrored_reposts` (
	`id` text PRIMARY KEY NOT NULL,
	`proxy_actor_id` text NOT NULL,
	`twitter_post_id` text NOT NULL,
	`object_id` text,
	`audience` text NOT NULL,
	`recipients` text DEFAULT '[]' NOT NULL,
	`notify_actor_id` text,
	`notify_inbox_url` text,
	`status` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`proxy_actor_id`) REFERENCES `proxy_actors`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mirrored_reposts_status_idx` ON `mirrored_reposts` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `mirrored_reposts_proxy_actor_post_unique` ON `mirrored_reposts` (`proxy_actor_id`,`twitter_post_id`);--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `latest_twitter_post_id` text;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `media` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `sensitive` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `quote_twitter_post_id` text;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `quote_object_id` text;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `edited_at` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `mirrored_posts_latest_twitter_post_id_unique` ON `mirrored_posts` (`latest_twitter_post_id`);--> statement-breakpoint
ALTER TABLE `proxy_actors` ADD `reposts_checked_at` integer;--> statement-breakpoint
ALTER TABLE `twitter_actions` ADD `content_digest` text;--> statement-breakpoint
ALTER TABLE `twitter_actions` ADD `fediverse_updated_at` integer;--> statement-breakpoint
CREATE INDEX `twitter_actions_target_idx` ON `twitter_actions` (`target_twitter_post_id`);