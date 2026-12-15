ALTER TABLE `bridge_config` DROP COLUMN `consecutive_auth_failures`;
--> statement-breakpoint
ALTER TABLE `bridge_config` DROP COLUMN `auth_paused_until`;
--> statement-breakpoint
ALTER TABLE `bridge_config` DROP COLUMN `recent_errors`;
