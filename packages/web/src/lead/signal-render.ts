/** Sentence for why a re-qualify request skipped a service. */
export const SKIP_REASONS = {
  running: "already being qualified",
  waiting_for_facts: "waiting for facts",
} as const;
