CREATE TABLE "trigger_pauses" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"trigger_name" text NOT NULL,
	"configuration_revision_id" uuid NOT NULL,
	"failures" integer NOT NULL,
	"paused_at" timestamp with time zone NOT NULL,
	"resumed_at" timestamp with time zone,
	"resumed_by" text
);
--> statement-breakpoint
ALTER TABLE "trigger_pauses" ADD CONSTRAINT "trigger_pauses_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "trigger_pauses_open_unique" ON "trigger_pauses" USING btree ("project_id","trigger_name") WHERE "trigger_pauses"."resumed_at" is null;