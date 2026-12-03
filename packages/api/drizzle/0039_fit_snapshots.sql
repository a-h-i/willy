ALTER TABLE "fits" ADD COLUMN "seq" bigint;--> statement-breakpoint
UPDATE "fits" f SET "seq" = n.seq
FROM (SELECT id, row_number() OVER (ORDER BY created_at, id) AS seq FROM "fits") n
WHERE f.id = n.id;--> statement-breakpoint
ALTER TABLE "fits" ALTER COLUMN "seq" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "fits" ALTER COLUMN "seq" ADD GENERATED ALWAYS AS IDENTITY (sequence name "fits_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
SELECT setval('"fits_seq_seq"', COALESCE(max("seq"), 1), max("seq") IS NOT NULL) FROM "fits";--> statement-breakpoint
ALTER TABLE "fits" ADD COLUMN "snapshot" jsonb;--> statement-breakpoint
WITH done AS (
  SELECT DISTINCT ON (payload->>'companyId', payload->>'serviceId', updated_at) id, payload, updated_at
  FROM "jobs"
  WHERE type = 'qualify_fit' AND status = 'done'
  ORDER BY payload->>'companyId', payload->>'serviceId', updated_at, id
), filled AS (
  SELECT f.id, jsonb_build_object(
    'version', 1,
    'trigger', 'grandfathered',
    'jobId', j.id,
    'service', jsonb_build_object(
      'slug', s.slug,
      'name', s.name,
      'pitch', s.pitch,
      'priceNotes', s.price_notes,
      'targetSignals', to_jsonb(s.target_signals),
      'disqualifiers', to_jsonb(s.disqualifiers),
      'priorityWeight', s.priority_weight,
      'active', s.active,
      'rules', s.rules,
      'llmThreshold', s.llm_threshold
    ),
    'dossier', j.payload->'dossier',
    'ruleResult', NULL,
    'llm', jsonb_build_object('provider', f.provider, 'model', f.model, 'fragments', f.fragments),
    'lane', 'local_llm',
    'promptVersion', f.prompt_version,
    'promptHash', 'grandfathered',
    'workerBuild', 'grandfathered',
    'apiBuild', 'grandfathered',
    'flagged', (
      SELECT COALESCE(jsonb_agg(sf.signal_key ORDER BY sf.signal_key), '[]'::jsonb)
      FROM "signal_flags" sf
      WHERE sf.company_id = f.company_id AND sf.signal_key IN (
        SELECT jsonb_array_elements_text(sentence->'citationKeys')
        FROM jsonb_array_elements(f.rationale || f.disqualifiers || COALESCE(f.ratings, '[]'::jsonb)) sentence
      )
    )
  ) AS snapshot
  FROM "fits" f
  JOIN "services" s ON s.id = f.service_id
  LEFT JOIN done j ON j.payload->>'companyId' = f.company_id::text
    AND j.payload->>'serviceId' = f.service_id::text
    AND j.updated_at = f.created_at
)
UPDATE "fits" SET "snapshot" = filled.snapshot FROM filled WHERE "fits".id = filled.id;--> statement-breakpoint
ALTER TABLE "fits" ALTER COLUMN "snapshot" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "fits_history_idx" ON "fits" USING btree ("company_id","service_id","seq" desc);
