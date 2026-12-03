UPDATE "jobs" SET "flow_node" = "jobs"."type", "company_id" = c."id",
  "idempotency_key" = 'flow:' || "jobs"."type" || ':' || c."domain"
FROM "companies" c
WHERE "jobs"."status" IN ('queued', 'leased')
  AND "jobs"."type" IN ('enrich_dns', 'enrich_http', 'enrich_pages', 'enrich_subdomains', 'enrich_jobs', 'enrich_github')
  AND c."domain" = "jobs"."payload"->>'domain';--> statement-breakpoint
INSERT INTO "reevaluations" ("company_id", "requested", "done", "requested_at")
SELECT c."id", 1, 0, now() FROM "companies" c
WHERE EXISTS (SELECT 1 FROM "signals" s WHERE s."company_id" = c."id")
  AND NOT EXISTS (SELECT 1 FROM "leads" l WHERE l."company_id" = c."id" AND l."rules_evaluated_at" IS NOT NULL)
ON CONFLICT ("company_id") DO UPDATE SET
  "requested" = "reevaluations"."requested" + 1,
  "requested_at" = CASE WHEN "reevaluations"."done" = "reevaluations"."requested" THEN now() ELSE "reevaluations"."requested_at" END;--> statement-breakpoint
UPDATE "flow_results" SET "data" = "flow_results"."data" || jsonb_build_object('feeds', coalesce(c."site_data"->'feeds', '[]'::jsonb))
FROM "companies" c
WHERE c."id" = "flow_results"."company_id" AND "flow_results"."node" = 'site';--> statement-breakpoint
INSERT INTO "flow_results" ("company_id", "node", "data", "job_id", "landed_at")
SELECT c."id", 'site', jsonb_build_object('findings', '[]'::jsonb, 'feeds', coalesce(c."site_data"->'feeds', '[]'::jsonb)), NULL, now()
FROM "companies" c
WHERE c."site_data" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "flow_results" fr WHERE fr."company_id" = c."id" AND fr."node" = 'site');--> statement-breakpoint
ALTER TABLE "companies" DROP COLUMN "site_data";
