ALTER TABLE "organization_triggers" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "organization_triggers" ADD COLUMN "deleted_name" text;