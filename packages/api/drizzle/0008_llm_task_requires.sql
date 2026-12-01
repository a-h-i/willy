-- Active qualify_fit jobs require the llm:qualify task instead of a model; queued ones also drop the model from their payload.
WITH pending AS (
  SELECT id FROM jobs
  WHERE type = 'qualify_fit'
    AND status IN ('queued', 'leased')
    AND (
      NOT ('llm:qualify' = ANY (requires))
      OR EXISTS (
        SELECT 1 FROM unnest(requires) AS r
        WHERE r = 'llm' OR (r LIKE 'llm:%' AND r <> 'llm:qualify')
      )
    )
  ORDER BY idempotency_key
  FOR UPDATE
)
UPDATE jobs SET
  requires = ARRAY(
    SELECT r FROM unnest(jobs.requires) AS r WHERE r <> 'llm' AND r NOT LIKE 'llm:%'
  ) || 'llm:qualify'::text,
  payload = CASE
    WHEN jobs.status = 'queued' THEN jobs.payload - 'provider' - 'model' - 'promptVersion'
    ELSE jobs.payload
  END,
  updated_at = CASE WHEN jobs.status = 'queued' THEN now() ELSE jobs.updated_at END
FROM pending
WHERE jobs.id = pending.id;
