ALTER TABLE "trigger_runs" ADD COLUMN "concurrency_group" text;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN "concurrency_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "trigger_runs" ADD COLUMN "superseded_by_run_id" uuid;--> statement-breakpoint
CREATE INDEX "trigger_runs_concurrency_idx" ON "trigger_runs" USING btree ("project_id","concurrency_group","created_at") WHERE "trigger_runs"."status" = 'running' and "trigger_runs"."concurrency_group" is not null;