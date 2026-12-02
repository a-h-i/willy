UPDATE "jobs" SET "status" = 'queued', "lease_token" = NULL, "lease_expires_at" = NULL, "attempts" = greatest("attempts" - 1, 0) WHERE "status" = 'leased';--> statement-breakpoint
ALTER TABLE "jobs" DROP CONSTRAINT "jobs_leased_by_workers_id_fk";--> statement-breakpoint
ALTER TABLE "jobs" DROP COLUMN "leased_by";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "leased_by_session" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_leased_by_session_worker_sessions_id_fk" FOREIGN KEY ("leased_by_session") REFERENCES "public"."worker_sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "jobs_leased_by_session_idx" ON "jobs" USING btree ("leased_by_session") WHERE "jobs"."leased_by_session" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "workers" DROP COLUMN "capabilities";--> statement-breakpoint
ALTER TABLE "workers" DROP COLUMN "prompts";
