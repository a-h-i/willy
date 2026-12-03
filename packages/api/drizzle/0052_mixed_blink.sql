CREATE TABLE "company_addresses" (
	"company_id" uuid NOT NULL,
	"host" text NOT NULL,
	"ip" "inet" NOT NULL,
	"observed_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "company_addresses_company_id_host_ip_pk" PRIMARY KEY("company_id","host","ip")
);
--> statement-breakpoint
ALTER TABLE "company_addresses" ADD CONSTRAINT "company_addresses_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;