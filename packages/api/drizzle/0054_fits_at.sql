ALTER TABLE "reevaluations" ADD COLUMN "fits_at" bigint;--> statement-breakpoint
UPDATE "reevaluations" SET "fits_at" = "requested" WHERE "done" < "requested";
