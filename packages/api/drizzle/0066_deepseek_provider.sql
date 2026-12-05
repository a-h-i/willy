UPDATE settings SET value = jsonb_set(value, '{qualify,provider}', '"deepseek"') WHERE key = 'llmTasks' AND value->'qualify'->>'provider' = 'openai' AND value->'qualify'->>'model' LIKE 'deepseek-%';
--> statement-breakpoint
UPDATE settings SET value = jsonb_set(value, '{facts,provider}', '"deepseek"') WHERE key = 'llmTasks' AND value->'facts'->>'provider' = 'openai' AND value->'facts'->>'model' LIKE 'deepseek-%';
--> statement-breakpoint
UPDATE settings SET value = jsonb_set(value, '{factsRemote,provider}', '"deepseek"') WHERE key = 'llmTasks' AND value->'factsRemote'->>'provider' = 'openai' AND value->'factsRemote'->>'model' LIKE 'deepseek-%';
--> statement-breakpoint
UPDATE settings SET value = jsonb_set(value, '{research,provider}', '"deepseek"') WHERE key = 'llmTasks' AND value->'research'->>'provider' = 'openai' AND value->'research'->>'model' LIKE 'deepseek-%';
--> statement-breakpoint
UPDATE jobs SET payload = jsonb_set(payload, '{model,provider}', '"deepseek"'), requires = ARRAY(SELECT regexp_replace(r, '^llm:openai:', 'llm:deepseek:') FROM unnest(requires) WITH ORDINALITY AS e(r, ord) ORDER BY ord) WHERE type IN ('research', 'traits', 'llm_extract') AND status IN ('queued', 'leased') AND payload->'model'->>'provider' = 'openai' AND payload->'model'->>'model' LIKE 'deepseek-%';
