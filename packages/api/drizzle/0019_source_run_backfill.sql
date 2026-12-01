UPDATE "companies" SET "source_run_id" = "creator"."run_id"
FROM (
	SELECT DISTINCT ON (c."id") c."id" AS "company_id", r."id" AS "run_id"
	FROM "companies" c
	JOIN "company_sources" cs ON cs."company_id" = c."id"
	JOIN "source_runs" r ON r."source_id" = cs."source_id"
		AND r."started_at" = c."first_seen_at"::timestamptz(3)
	WHERE c."source_run_id" IS NULL
	ORDER BY c."id", r."started_at", r."id"
) "creator"
WHERE "companies"."id" = "creator"."company_id";
