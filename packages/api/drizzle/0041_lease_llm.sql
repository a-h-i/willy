ALTER TABLE "jobs" ADD COLUMN "lease_llm" jsonb;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "lease_prompt_sha256" text;