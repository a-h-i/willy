CREATE TABLE "lead_transition_services" (
	"transition_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"service_name" text NOT NULL,
	CONSTRAINT "lead_transition_services_transition_id_service_id_pk" PRIMARY KEY("transition_id","service_id")
);
--> statement-breakpoint
CREATE TABLE "lead_transitions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"from_status" text,
	"to_status" text NOT NULL,
	"actor" text NOT NULL,
	"reason" text,
	"verdict" text,
	"at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "status" text DEFAULT 'new' NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "status_reason" text;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "status_at" timestamp (3) with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "user_acted_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "lead_transition_services" ADD CONSTRAINT "lead_transition_services_transition_id_lead_transitions_id_fk" FOREIGN KEY ("transition_id") REFERENCES "public"."lead_transitions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "lead_transitions" ADD CONSTRAINT "lead_transitions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "lead_transition_services_service_id_idx" ON "lead_transition_services" USING btree ("service_id");--> statement-breakpoint
CREATE INDEX "lead_transitions_company_at_idx" ON "lead_transitions" USING btree ("company_id","at" desc,"id" desc);--> statement-breakpoint
CREATE INDEX "lead_transitions_to_status_at_idx" ON "lead_transitions" USING btree ("to_status","at");