CREATE TABLE "cloud_range_state" (
	"provider" text PRIMARY KEY NOT NULL,
	"version" text NOT NULL,
	"checked_at" timestamp (3) with time zone NOT NULL,
	"changed_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cloud_ranges" (
	"provider" text NOT NULL,
	"region" text NOT NULL,
	"area" text NOT NULL,
	"service" text NOT NULL,
	"prefix" "cidr" NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cloud_ranges_prefix_idx" ON "cloud_ranges" USING gist ("prefix" inet_ops);--> statement-breakpoint
CREATE INDEX "jobs_cloud_ranges_created_idx" ON "jobs" USING btree ("created_at") WHERE "jobs"."type" = 'cloud_ranges';