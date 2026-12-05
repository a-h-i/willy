CREATE TABLE "robots_cache" (
	"origin" text PRIMARY KEY NOT NULL,
	"result" jsonb NOT NULL,
	"etag" text,
	"last_modified" text,
	"fetched_at" timestamp (3) with time zone NOT NULL,
	"revalidate_at" timestamp (3) with time zone NOT NULL,
	"expires_at" timestamp (3) with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "robots_cache_expires_at_idx" ON "robots_cache" USING btree ("expires_at");