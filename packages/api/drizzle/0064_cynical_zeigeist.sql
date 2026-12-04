CREATE TABLE "company_research" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"job_id" uuid,
	"status" text NOT NULL,
	"reason" text,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text,
	"prompt_hash" text,
	"service_slugs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"brief" text,
	"sources" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"usage" jsonb,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp (3) with time zone,
	"finished_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone,
	CONSTRAINT "company_research_job_id_unique" UNIQUE("job_id")
);
--> statement-breakpoint
DROP INDEX "jobs_step_retention_idx";--> statement-breakpoint
ALTER TABLE "company_research" ADD CONSTRAINT "company_research_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "company_research_company_finished_idx" ON "company_research" USING btree ("company_id","finished_at" desc);--> statement-breakpoint
CREATE INDEX "jobs_research_failed_idx" ON "jobs" USING btree ("updated_at") WHERE "jobs"."type" = 'research' AND "jobs"."status" = 'failed';--> statement-breakpoint
CREATE INDEX "jobs_step_retention_idx" ON "jobs" USING btree ("updated_at") WHERE "jobs"."status" IN ('done', 'failed') AND "jobs"."type" IN ('feed_fetch', 'hn_search', 'web_search', 'llm_extract', 'research', 'traits') AND "jobs"."payload" <> '{}'::jsonb;