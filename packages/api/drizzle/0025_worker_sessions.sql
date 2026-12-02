CREATE TABLE "worker_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"worker_id" uuid NOT NULL,
	"protocol_version" integer NOT NULL,
	"build_version" text NOT NULL,
	"instance" text NOT NULL,
	"capabilities" text[] NOT NULL,
	"lanes" jsonb NOT NULL,
	"prompts" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"last_heartbeat_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_reason" text
);
--> statement-breakpoint
ALTER TABLE "worker_sessions" ADD CONSTRAINT "worker_sessions_worker_id_workers_id_fk" FOREIGN KEY ("worker_id") REFERENCES "public"."workers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "worker_sessions_worker_id_idx" ON "worker_sessions" USING btree ("worker_id");--> statement-breakpoint
CREATE INDEX "worker_sessions_expires_at_idx" ON "worker_sessions" USING btree ("expires_at");