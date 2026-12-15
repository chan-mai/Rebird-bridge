ALTER TABLE `mirrored_likes` ADD `unliked_at` integer;--> statement-breakpoint
ALTER TABLE `mirrored_likes` ADD `undo_delivered_at` integer;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `deletion_suspected_at` integer;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `deleted_at` integer;--> statement-breakpoint
ALTER TABLE `mirrored_posts` ADD `deletion_delivered_at` integer;