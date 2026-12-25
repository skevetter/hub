ALTER TABLE "alert_deliveries" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "summary_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "summary_time" text;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "summary_timezone" text;--> statement-breakpoint
ALTER TABLE "alert_settings" ADD COLUMN "summary_next_at" timestamp with time zone;