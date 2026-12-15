CREATE TABLE "membership_removal" (
	"user_id" uuid NOT NULL,
	"organization_id" text NOT NULL,
	"removed_at" timestamp(6) with time zone NOT NULL,
	CONSTRAINT "membership_removal_user_id_organization_id_pk" PRIMARY KEY("user_id","organization_id")
);
--> statement-breakpoint
ALTER TABLE "membership_removal" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "membership_removal_removed_at_index" ON "membership_removal" USING btree ("removed_at");--> statement-breakpoint
CREATE POLICY "organization_isolation" ON "membership_removal" AS PERMISSIVE FOR ALL TO public USING (current_setting('app.organization_ids', true) IS NULL OR organization_id = ANY(coalesce(nullif(current_setting('app.organization_ids', true), ''), '{}')::text[])) WITH CHECK (current_setting('app.organization_ids', true) IS NULL OR organization_id = ANY(coalesce(nullif(current_setting('app.organization_ids', true), ''), '{}')::text[]));