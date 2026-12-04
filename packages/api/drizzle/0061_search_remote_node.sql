UPDATE jobs SET flow_node = 'search-remote', idempotency_key = replace(idempotency_key, 'flow:search-gemini:', 'flow:search-remote:') WHERE flow_node = 'search-gemini';
--> statement-breakpoint
UPDATE flow_results SET node = 'search-remote' WHERE node = 'search-gemini';
--> statement-breakpoint
UPDATE signals SET value = jsonb_set(value, '{provider}', '"search-remote"') WHERE type IN ('team_size', 'headquarters', 'founded', 'leader') AND value->>'provider' = 'search-gemini';
--> statement-breakpoint
UPDATE fits SET snapshot = jsonb_set(snapshot, '{dossier,signals}', (SELECT jsonb_agg(CASE WHEN s->>'type' IN ('team_size', 'headquarters', 'founded', 'leader') AND s->'value'->>'provider' = 'search-gemini' THEN jsonb_set(s, '{value,provider}', '"search-remote"') ELSE s END ORDER BY ord) FROM jsonb_array_elements(snapshot->'dossier'->'signals') WITH ORDINALITY AS e(s, ord))) WHERE snapshot->'dossier'->'signals' @> '[{"value": {"provider": "search-gemini"}}]';
--> statement-breakpoint
UPDATE fits SET citations = (SELECT jsonb_agg(CASE WHEN c->>'source' = 'signal' AND c->>'type' IN ('team_size', 'headquarters', 'founded', 'leader') AND c->'value'->>'provider' = 'search-gemini' THEN jsonb_set(c, '{value,provider}', '"search-remote"') ELSE c END ORDER BY ord) FROM jsonb_array_elements(citations) WITH ORDINALITY AS e(c, ord)) WHERE citations @> '[{"value": {"provider": "search-gemini"}}]';
--> statement-breakpoint
UPDATE jobs SET payload = jsonb_set(payload, '{dossier,signals}', (SELECT jsonb_agg(CASE WHEN s->>'type' IN ('team_size', 'headquarters', 'founded', 'leader') AND s->'value'->>'provider' = 'search-gemini' THEN jsonb_set(s, '{value,provider}', '"search-remote"') ELSE s END ORDER BY ord) FROM jsonb_array_elements(payload->'dossier'->'signals') WITH ORDINALITY AS e(s, ord))) WHERE type = 'qualify_fit' AND payload->'dossier'->'signals' @> '[{"value": {"provider": "search-gemini"}}]';
