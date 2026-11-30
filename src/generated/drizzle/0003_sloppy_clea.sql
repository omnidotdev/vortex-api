CREATE TABLE "subscription_delivery_attempt" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"delivery_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"attempt" integer NOT NULL,
	"outcome" text NOT NULL,
	"http_status" integer,
	"error_class" text,
	"error" text,
	"duration_ms" integer,
	"started_at" timestamp(6) with time zone NOT NULL,
	"finished_at" timestamp(6) with time zone NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "subscription_delivery_attempt" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscription_delivery" ALTER COLUMN "next_retry_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "subscription_delivery" ALTER COLUMN "completed_at" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "subscription_delivery" ADD COLUMN "event" jsonb;--> statement-breakpoint
ALTER TABLE "subscription_delivery" ADD COLUMN "error_class" text;--> statement-breakpoint
ALTER TABLE "subscription_delivery" ADD COLUMN "last_attempt_at" timestamp(6) with time zone;--> statement-breakpoint
ALTER TABLE "subscription_delivery_attempt" ADD CONSTRAINT "subscription_delivery_attempt_delivery_id_subscription_delivery_id_fk" FOREIGN KEY ("delivery_id") REFERENCES "public"."subscription_delivery"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "subscription_delivery_attempt_delivery_idx" ON "subscription_delivery_attempt" USING btree ("delivery_id");--> statement-breakpoint
CREATE INDEX "subscription_delivery_attempt_org_idx" ON "subscription_delivery_attempt" USING btree ("organization_id");--> statement-breakpoint
CREATE INDEX "subscription_delivery_event_idx" ON "subscription_delivery" USING btree ("event_id");--> statement-breakpoint
CREATE POLICY "organization_isolation" ON "subscription_delivery_attempt" AS PERMISSIVE FOR ALL TO public USING (current_setting('app.organization_ids', true) IS NULL OR organization_id = ANY(coalesce(nullif(current_setting('app.organization_ids', true), ''), '{}')::text[])) WITH CHECK (current_setting('app.organization_ids', true) IS NULL OR organization_id = ANY(coalesce(nullif(current_setting('app.organization_ids', true), ''), '{}')::text[]));