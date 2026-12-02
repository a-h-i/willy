ALTER TABLE "company_pages" ADD COLUMN "source" text DEFAULT 'site' NOT NULL;--> statement-breakpoint
ALTER TABLE "company_pages" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "company_pages" ADD COLUMN "snippet" text;--> statement-breakpoint
ALTER TABLE "company_pages" ADD COLUMN "score" real;--> statement-breakpoint
ALTER TABLE "company_pages" ADD COLUMN "published_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "company_pages" ADD COLUMN "purpose" text;