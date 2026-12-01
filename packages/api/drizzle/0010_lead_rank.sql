ALTER TABLE "leads" ADD COLUMN "score" double precision;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "top_service_id" uuid;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "breakdown" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "why" jsonb;--> statement-breakpoint
ALTER TABLE "leads" ADD COLUMN "ranked_at" timestamp with time zone;