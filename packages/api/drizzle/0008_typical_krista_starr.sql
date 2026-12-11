ALTER TABLE "jobs" ADD COLUMN "side_effect" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "worker_sessions" ADD COLUMN "side_effect_tools" text[] DEFAULT '{}'::text[] NOT NULL;