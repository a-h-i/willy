CREATE TABLE "reevaluations" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"requested" bigint DEFAULT 0 NOT NULL,
	"done" bigint DEFAULT 0 NOT NULL,
	"requested_at" timestamp (3) with time zone NOT NULL,
	"evidence_at" timestamp (3) with time zone,
	"merge_at" bigint,
	"attempts" integer DEFAULT 0 NOT NULL,
	"retry_at" timestamp (3) with time zone,
	"last_error" text
);
--> statement-breakpoint
ALTER TABLE "fits" ADD COLUMN "merge_seq" integer;--> statement-breakpoint
UPDATE "fits" SET "merge_seq" = c."merge_seq" FROM "companies" c
WHERE c."id" = "fits"."company_id" AND "fits"."superseded_at" IS NULL AND "fits"."stale_at" IS NULL;--> statement-breakpoint
ALTER TABLE "reevaluations" ADD CONSTRAINT "reevaluations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reevaluations_outstanding_idx" ON "reevaluations" USING btree ("requested_at") WHERE "reevaluations"."done" < "reevaluations"."requested";