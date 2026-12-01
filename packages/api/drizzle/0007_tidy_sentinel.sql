ALTER TABLE "fits" ADD COLUMN "provider" text DEFAULT 'ollama' NOT NULL;--> statement-breakpoint
ALTER TABLE "fits" ADD COLUMN "fragments" jsonb DEFAULT '[]'::jsonb NOT NULL;