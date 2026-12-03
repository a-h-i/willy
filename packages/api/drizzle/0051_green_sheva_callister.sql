CREATE TABLE "contact_name_keys" (
	"company_id" uuid NOT NULL,
	"name_key" text NOT NULL,
	"contact_id" uuid NOT NULL,
	CONSTRAINT "contact_name_keys_company_id_name_key_pk" PRIMARY KEY("company_id","name_key")
);
--> statement-breakpoint
ALTER TABLE "contact_name_keys" ADD CONSTRAINT "contact_name_keys_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_name_keys" ADD CONSTRAINT "contact_name_keys_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
INSERT INTO "contact_name_keys" ("company_id", "name_key", "contact_id") SELECT "company_id", "name_key", "id" FROM "contacts";
