ALTER TABLE "source_runs" ADD COLUMN "added_by" uuid;--> statement-breakpoint
ALTER TABLE "source_runs" ADD COLUMN "domain" text;--> statement-breakpoint
ALTER TABLE "source_runs" ADD CONSTRAINT "source_runs_added_by_users_id_fk" FOREIGN KEY ("added_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;