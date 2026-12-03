CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"title" text,
	"role_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"email" text,
	"email_source" text,
	"known_personally" boolean DEFAULT false NOT NULL,
	"urls" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"user_fields" text[] DEFAULT '{}'::text[] NOT NULL,
	"hidden_at" timestamp (3) with time zone,
	"hidden_by" uuid,
	"created_at" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "contacts_hidden_by_whom" CHECK (("contacts"."hidden_at" IS NULL) = ("contacts"."hidden_by" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_hidden_by_users_id_fk" FOREIGN KEY ("hidden_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contacts_company_name_key_idx" ON "contacts" USING btree ("company_id","name_key");