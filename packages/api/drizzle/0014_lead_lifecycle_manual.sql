WITH "manual" AS (
	SELECT l."company_id", l."status" AS "from_status",
		CASE l."manual_status" WHEN 'not_a_fit' THEN 'disqualified' ELSE l."manual_status" END AS "to_status",
		l."manual_reason" AS "reason",
		date_trunc('milliseconds', coalesce(l."manual_status_at", l."status_at")) AS "at"
	FROM "leads" l
	WHERE l."manual_status" IS NOT NULL
		AND NOT EXISTS (
			SELECT 1 FROM "lead_transitions" t WHERE t."company_id" = l."company_id" AND t."actor" = 'user'
		)
), "moved" AS (
	INSERT INTO "lead_transitions" ("company_id", "from_status", "to_status", "actor", "reason", "at")
	SELECT "company_id", "from_status", "to_status", 'user', "reason", "at" FROM "manual"
)
UPDATE "leads" SET "status" = "manual"."to_status", "status_reason" = NULL,
	"status_at" = "manual"."at", "user_acted_at" = "manual"."at"
FROM "manual"
WHERE "leads"."company_id" = "manual"."company_id";--> statement-breakpoint
UPDATE "feedback_events" SET "kind" = 'disqualified' WHERE "kind" = 'not_a_fit';
