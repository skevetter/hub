DROP INDEX "workflow_step_runs_trigger_ordinal_unique";--> statement-breakpoint
DROP INDEX "workflow_step_runs_trigger_step_unique";--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD COLUMN "iteration" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD COLUMN "attempt" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_step_runs" ADD COLUMN "repeat_decided" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_step_runs_trigger_ordinal_unique" ON "workflow_step_runs" USING btree ("trigger_run_id","ordinal","iteration","attempt");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_step_runs_trigger_step_unique" ON "workflow_step_runs" USING btree ("trigger_run_id","step_id","iteration","attempt");