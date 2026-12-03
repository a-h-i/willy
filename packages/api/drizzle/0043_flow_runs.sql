CREATE TABLE "flow_runs" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"started_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "flow_runs" ADD CONSTRAINT "flow_runs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "flow_runs" ("company_id", "started_at")
SELECT "id", "flows_run_at" FROM "companies" WHERE "flows_run_at" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "companies" DROP COLUMN "flows_run_at";