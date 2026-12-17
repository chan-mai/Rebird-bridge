CREATE TABLE `deferred_twitter_posts` (
	`proxy_actor_id` text NOT NULL,
	`twitter_post_id` text NOT NULL,
	`post` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
	PRIMARY KEY(`proxy_actor_id`, `twitter_post_id`),
	FOREIGN KEY (`proxy_actor_id`) REFERENCES `proxy_actors`(`id`) ON UPDATE no action ON DELETE cascade
);
