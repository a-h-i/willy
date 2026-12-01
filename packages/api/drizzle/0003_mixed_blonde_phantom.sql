CREATE TABLE "feedback_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"signal_key" text,
	"service_id" uuid,
	"reason" text,
	"context" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"score" integer NOT NULL,
	"rationale" jsonb NOT NULL,
	"disqualifiers" jsonb NOT NULL,
	"citations" jsonb NOT NULL,
	"rule_score" integer NOT NULL,
	"model" text NOT NULL,
	"prompt_version" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "leads" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"manual_status" text,
	"manual_reason" text,
	"manual_status_at" timestamp with time zone,
	"rules_evaluated_at" timestamp with time zone,
	"fits_checked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rule_results" (
	"company_id" uuid NOT NULL,
	"service_id" uuid NOT NULL,
	"score" integer NOT NULL,
	"passed" boolean NOT NULL,
	"disqualified" boolean NOT NULL,
	"matches" jsonb NOT NULL,
	"evaluated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rule_results_company_id_service_id_pk" PRIMARY KEY("company_id","service_id")
);
--> statement-breakpoint
CREATE TABLE "signal_flags" (
	"company_id" uuid NOT NULL,
	"signal_key" text NOT NULL,
	"signal_type" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signal_flags_company_id_signal_key_pk" PRIMARY KEY("company_id","signal_key")
);
--> statement-breakpoint
DROP INDEX "jobs_status_run_after_idx";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "priority" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "rules" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "llm_threshold" integer DEFAULT 25 NOT NULL;--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "rules_updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "signals" ADD COLUMN "key" text;--> statement-breakpoint
ALTER TABLE "signals" ADD COLUMN "first_seen_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "weight" real DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "feedback_events" ADD CONSTRAINT "feedback_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fits" ADD CONSTRAINT "fits_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fits" ADD CONSTRAINT "fits_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leads" ADD CONSTRAINT "leads_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rule_results" ADD CONSTRAINT "rule_results_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rule_results" ADD CONSTRAINT "rule_results_service_id_services_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "signal_flags" ADD CONSTRAINT "signal_flags_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feedback_events_company_id_idx" ON "feedback_events" USING btree ("company_id");--> statement-breakpoint
CREATE UNIQUE INDEX "fits_current_idx" ON "fits" USING btree ("company_id","service_id") WHERE "fits"."superseded_at" IS NULL;--> statement-breakpoint
CREATE INDEX "jobs_status_priority_run_after_idx" ON "jobs" USING btree ("status","priority" desc,"run_after");--> statement-breakpoint
CREATE UNIQUE INDEX "signals_company_step_key_idx" ON "signals" USING btree ("company_id","step","key") WHERE "signals"."key" IS NOT NULL;