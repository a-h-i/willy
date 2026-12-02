ALTER TABLE "companies" ADD COLUMN "merge_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "fits" ADD COLUMN "stale_at" timestamp (3) with time zone;