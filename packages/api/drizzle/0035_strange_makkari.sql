ALTER TABLE "services" ALTER COLUMN "active" SET DEFAULT false;--> statement-breakpoint
ALTER TABLE "services" ADD COLUMN "activated_at" timestamp (3) with time zone;