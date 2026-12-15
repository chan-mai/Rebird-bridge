CREATE TABLE `mirrored_post_delivery_targets` (
	`mirrored_post_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`inbox_url` text NOT NULL,
	`shared_inbox_url` text,
	PRIMARY KEY(`mirrored_post_id`, `actor_id`),
	FOREIGN KEY (`mirrored_post_id`) REFERENCES `mirrored_posts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `existence_checked_at` integer;