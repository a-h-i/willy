UPDATE settings SET value = (value - 'qualify') || jsonb_build_object('fit', value->'qualify') WHERE key = 'llmTasks' AND value ? 'qualify' AND NOT value ? 'fit';
--> statement-breakpoint
UPDATE settings SET value = value - 'qualify' WHERE key = 'llmTasks' AND value ? 'qualify' AND value ? 'fit';
