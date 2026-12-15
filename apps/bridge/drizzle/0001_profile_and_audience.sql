CREATE TABLE `mirrored_post_recipients` (
	`mirrored_post_id` text NOT NULL,
	`actor_id` text NOT NULL,
	PRIMARY KEY(`mirrored_post_id`, `actor_id`),
	FOREIGN KEY (`mirrored_post_id`) REFERENCES `mirrored_posts`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `audience` text DEFAULT 'public' NOT NULL;--> statement-breakpoint
ALTER TABLE `proxy_actors` ADD `display_name` text;--> statement-breakpoint
ALTER TABLE `proxy_actors` ADD `bio` text;--> statement-breakpoint
ALTER TABLE `proxy_actors` ADD `avatar_url` text;--> statement-breakpoint
ALTER TABLE `proxy_actors` ADD `banner_url` text;--> statement-breakpoint
ALTER TABLE `proxy_actors` ADD `twitter_protected` integer DEFAULT false NOT NULL;