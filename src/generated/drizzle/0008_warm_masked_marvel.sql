ALTER TABLE "workflow_run" ADD COLUMN "waiting_step_id" text;--> statement-breakpoint
ALTER TABLE "workflow_run" ADD COLUMN "waiting_until" timestamp(6) with time zone;