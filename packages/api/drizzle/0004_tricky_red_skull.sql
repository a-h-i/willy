CREATE TABLE "signal_first_seen" (
	"company_id" uuid NOT NULL,
	"key" text NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "signal_first_seen_company_id_key_pk" PRIMARY KEY("company_id","key")
);
--> statement-breakpoint
ALTER TABLE "signal_first_seen" ADD CONSTRAINT "signal_first_seen_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signals" DROP COLUMN "first_seen_at";