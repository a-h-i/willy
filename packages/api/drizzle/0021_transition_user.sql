ALTER TABLE "lead_transitions" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "lead_transitions" ADD CONSTRAINT "lead_transitions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
UPDATE "lead_transitions" SET "user_id" = (SELECT "id" FROM "users" ORDER BY "created_at", "id" LIMIT 1) WHERE "actor" = 'user' AND "user_id" IS NULL;
