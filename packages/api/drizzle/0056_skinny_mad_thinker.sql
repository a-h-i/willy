CREATE TABLE "company_industries" (
	"company_id" uuid NOT NULL,
	"anchor_id" uuid NOT NULL,
	"score" real NOT NULL,
	CONSTRAINT "company_industries_company_id_anchor_id_pk" PRIMARY KEY("company_id","anchor_id")
);
--> statement-breakpoint
CREATE TABLE "industry_anchors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"key" text NOT NULL,
	"label" text NOT NULL,
	"description" text NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	"archived_at" timestamp (3) with time zone,
	CONSTRAINT "industry_anchors_key_unique" UNIQUE("key")
);
--> statement-breakpoint
ALTER TABLE "company_industries" ADD CONSTRAINT "company_industries_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_industries" ADD CONSTRAINT "company_industries_anchor_id_industry_anchors_id_fk" FOREIGN KEY ("anchor_id") REFERENCES "public"."industry_anchors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "company_industries_anchor_idx" ON "company_industries" USING btree ("anchor_id");