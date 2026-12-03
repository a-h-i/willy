-- Existing services count as activated at their creation.
UPDATE "services" SET "activated_at" = date_trunc('milliseconds', "created_at");
