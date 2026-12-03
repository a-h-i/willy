CREATE TABLE "customer_profile_services" (
	"profile_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	CONSTRAINT "customer_profile_services_profile_id_service_id_pk" PRIMARY KEY("profile_id","service_id")
);
--> statement-breakpoint
CREATE TABLE "customer_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"size_min" integer,
	"size_max" integer,
	"regions" text[] DEFAULT '{}'::text[] NOT NULL,
	"stages" text[] DEFAULT '{}'::text[] NOT NULL,
	"industries" text[] DEFAULT '{}'::text[] NOT NULL,
	"role_kinds" text[] DEFAULT '{}'::text[] NOT NULL,
	"titles" text[] DEFAULT '{}'::text[] NOT NULL,
	"pains" text[] DEFAULT '{}'::text[] NOT NULL,
	"triggers" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp (3) with time zone NOT NULL,
	"updated_at" timestamp (3) with time zone NOT NULL,
	"updated_by" uuid,
	"updated_via" text,
	CONSTRAINT "customer_profiles_name_unique" UNIQUE("name"),
	CONSTRAINT "customer_profiles_size_order" CHECK ("customer_profiles"."size_max" >= "customer_profiles"."size_min")
);
--> statement-breakpoint
ALTER TABLE "customer_profile_services" ADD CONSTRAINT "customer_profile_services_profile_id_customer_profiles_id_fk" FOREIGN KEY ("profile_id") REFERENCES "public"."customer_profiles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_profile_services" ADD CONSTRAINT "customer_profile_services_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_profiles" ADD CONSTRAINT "customer_profiles_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_profile_services_service_idx" ON "customer_profile_services" USING btree ("service_id");