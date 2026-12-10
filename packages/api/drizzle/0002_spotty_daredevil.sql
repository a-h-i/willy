ALTER TABLE "jobs" ADD COLUMN "requires_any" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "connector" text;