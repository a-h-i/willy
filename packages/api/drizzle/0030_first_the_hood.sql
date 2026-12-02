ALTER TABLE "jobs" ADD COLUMN "flow_node" text;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "company_id" uuid;--> statement-breakpoint
CREATE INDEX "jobs_company_active_idx" ON "jobs" USING btree ("company_id") WHERE "jobs"."status" IN ('queued', 'leased');