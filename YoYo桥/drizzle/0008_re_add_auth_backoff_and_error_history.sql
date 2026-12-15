ALTER TABLE `bridge_config` ADD COLUMN `consecutive_auth_failures` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `bridge_config` ADD COLUMN `auth_paused_until` integer;
--> statement-breakpoint
ALTER TABLE `bridge_config` ADD COLUMN `recent_errors` text NOT NULL DEFAULT '[]';
