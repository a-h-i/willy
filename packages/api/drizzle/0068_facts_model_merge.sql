UPDATE settings SET value = value - 'factsRemote' WHERE key = 'llmTasks' AND value ? 'factsRemote';
--> statement-breakpoint
UPDATE jobs SET status = 'done', result = NULL, lease_token = NULL, lease_expires_at = NULL, leased_by_session = NULL, updated_at = now() WHERE flow_node = 'search-remote' AND status IN ('queued', 'leased');
