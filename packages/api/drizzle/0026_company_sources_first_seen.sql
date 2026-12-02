ALTER TABLE "company_sources" ADD COLUMN "first_seen_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
UPDATE "company_sources" SET "first_seen_at" = "seen_at";
--> statement-breakpoint
UPDATE "company_sources" cs SET "first_seen_at" = c."first_seen_at" FROM "companies" c JOIN "source_runs" r ON r."id" = c."source_run_id" WHERE c."id" = cs."company_id" AND r."source_id" = cs."source_id";
