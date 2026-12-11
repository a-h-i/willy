CREATE TABLE "company_sightings" (
	"company_id" uuid NOT NULL,
	"pipeline_id" uuid NOT NULL,
	"source_url" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "company_sightings_company_id_pipeline_id_pk" PRIMARY KEY("company_id","pipeline_id")
);
--> statement-breakpoint
INSERT INTO "company_sightings" ("company_id", "pipeline_id", "source_url", "first_seen_at")
SELECT DISTINCT ON (cs."company_id") cs."company_id", p."id", cs."source_url", cs."first_seen_at"
FROM "company_sources" cs
JOIN "sources" s ON s."id" = cs."source_id" AND s."kind" = 'manual'
JOIN "settings" st ON st."key" = 'seededPipelines'
JOIN "pipelines" p ON p."id"::text = st."value"->>'manual'
ORDER BY cs."company_id", cs."first_seen_at"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
ALTER TABLE "companies" DROP CONSTRAINT "companies_source_run_id_source_runs_id_fk";
--> statement-breakpoint
DROP INDEX "companies_source_run_id_idx";--> statement-breakpoint
ALTER TABLE "company_sources" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "source_runs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "sources" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "company_sources" CASCADE;--> statement-breakpoint
DROP TABLE "source_runs" CASCADE;--> statement-breakpoint
DROP TABLE "sources" CASCADE;--> statement-breakpoint
ALTER TABLE "company_sightings" ADD CONSTRAINT "company_sightings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_sightings" ADD CONSTRAINT "company_sightings_pipeline_id_pipelines_id_fk" FOREIGN KEY ("pipeline_id") REFERENCES "public"."pipelines"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "companies" DROP COLUMN "source_run_id";