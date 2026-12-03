-- Every lead's rank is stale as of this migration, so the rank sweep refreshes each once.
INSERT INTO "settings" ("key", "value")
VALUES ('rankEpoch', to_jsonb(to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
ON CONFLICT ("key") DO UPDATE SET "value" = EXCLUDED."value";
