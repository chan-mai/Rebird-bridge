CREATE TABLE `mirrored_likes` (
	`id` text PRIMARY KEY NOT NULL,
	`proxy_actor_id` text NOT NULL,
	`twitter_action_id` text NOT NULL,
	`target_object_id` text NOT NULL,
	`target_actor_id` text NOT NULL,
	`target_inbox_url` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`proxy_actor_id`) REFERENCES `proxy_actors`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`twitter_action_id`) REFERENCES `twitter_actions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `mirrored_likes_status_idx` ON `mirrored_likes` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `mirrored_likes_proxy_actor_action_unique` ON `mirrored_likes` (`proxy_actor_id`,`twitter_action_id`);--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `reply_to_object_id` text;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `reply_to_actor_id` text;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `reply_to_actor_handle` text;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `reply_to_inbox_url` text;