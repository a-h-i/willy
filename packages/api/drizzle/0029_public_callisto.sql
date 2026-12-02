CREATE TABLE "flow_results" (
	"company_id" uuid NOT NULL,
	"node" text NOT NULL,
	"data" jsonb NOT NULL,
	"job_id" uuid,
	"landed_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "flow_results_company_id_node_pk" PRIMARY KEY("company_id","node")
);
--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "site_data" jsonb;--> statement-breakpoint
ALTER TABLE "companies" ADD COLUMN "flows_run_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "flow_results" ADD CONSTRAINT "flow_results_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;