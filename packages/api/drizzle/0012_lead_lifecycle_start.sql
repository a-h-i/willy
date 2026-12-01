INSERT INTO "leads" ("company_id", "status_at")
SELECT "id", date_trunc('milliseconds', "first_seen_at") FROM "companies"
ON CONFLICT DO NOTHING;--> statement-breakpoint
WITH "first" AS (
	INSERT INTO "lead_transitions" ("company_id", "from_status", "to_status", "actor", "at")
	SELECT c."id", NULL, 'new', 'willy', date_trunc('milliseconds', c."first_seen_at")
	FROM "leads" l
	JOIN "companies" c ON c."id" = l."company_id"
	WHERE NOT EXISTS (SELECT 1 FROM "lead_transitions" t WHERE t."company_id" = l."company_id")
	RETURNING "company_id", "at"
)
UPDATE "leads" SET "status_at" = "first"."at", "ranked_at" = NULL
FROM "first"
WHERE "leads"."company_id" = "first"."company_id";
