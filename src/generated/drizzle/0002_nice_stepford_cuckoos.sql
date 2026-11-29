CREATE TABLE "usage_counter" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"meter_key" text NOT NULL,
	"period_start" date NOT NULL,
	"count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp(6) with time zone DEFAULT now(),
	"updated_at" timestamp(6) with time zone DEFAULT now()
);
--> statement-breakpoint
ALTER TABLE "usage_counter" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "usage_counter_organization_id_meter_key_period_start_index" ON "usage_counter" USING btree ("organization_id","meter_key","period_start");--> statement-breakpoint
CREATE INDEX "usage_counter_period_start_index" ON "usage_counter" USING btree ("period_start");--> statement-breakpoint
CREATE POLICY "organization_isolation" ON "usage_counter" AS PERMISSIVE FOR ALL TO public USING (current_setting('app.organization_ids', true) IS NULL OR organization_id = ANY(coalesce(nullif(current_setting('app.organization_ids', true), ''), '{}')::text[])) WITH CHECK (current_setting('app.organization_ids', true) IS NULL OR organization_id = ANY(coalesce(nullif(current_setting('app.organization_ids', true), ''), '{}')::text[]));