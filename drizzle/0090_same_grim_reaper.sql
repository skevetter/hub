CREATE TABLE "run_workspaces" (
	"trigger_run_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" text NOT NULL,
	"daemon_id" uuid NOT NULL,
	"workspace_id" text NOT NULL,
	"repository" text NOT NULL,
	"base" text NOT NULL,
	"branch" text NOT NULL,
	"path" text,
	"created_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone,
	"kept_at" timestamp with time zone,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "run_workspaces" ADD CONSTRAINT "run_workspaces_trigger_run_id_trigger_runs_id_fk" FOREIGN KEY ("trigger_run_id") REFERENCES "public"."trigger_runs"("id") ON DELETE cascade ON UPDATE no action;