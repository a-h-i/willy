CREATE TABLE "capability_offers" (
	"capability" text PRIMARY KEY NOT NULL,
	"tool" jsonb,
	"last_offered_at" timestamp with time zone NOT NULL
);
