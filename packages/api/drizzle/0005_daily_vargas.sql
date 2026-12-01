CREATE TABLE "enrich_steps" (
	"company_id" uuid NOT NULL,
	"step" text NOT NULL,
	"completed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "enrich_steps_company_id_step_pk" PRIMARY KEY("company_id","step")
);
--> statement-breakpoint
ALTER TABLE "signals" ADD COLUMN "evidence" text;--> statement-breakpoint
ALTER TABLE "enrich_steps" ADD CONSTRAINT "enrich_steps_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
UPDATE "signals" SET "evidence" = "value"->>'evidence', "value" = "value" - 'evidence' WHERE "type" = 'hosting' AND "value" ? 'evidence';
