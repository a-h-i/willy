import {
  buildQualifyPrompt,
  type FitOutputV3,
  JOBS,
  type LeaseLlm,
  LeaseLlmSchema,
  normalizeFitOutput,
  QUALIFY_PROMPT_VERSION,
  qualifyOutputSchema,
} from "@willy/shared";
import { stripNul } from "../jobs/queue";
import { promptSha256 } from "./lease-prompt";

/** A fit's completion checked before its transaction: the lease's model, the prompt it was sent and the model's output. */
export interface PreparedFit {
  llm: LeaseLlm;
  prompt: { system: string; user: string; sha256: string };
  output: FitOutputV3;
}

export const PROMPT_CHANGED_IN_LEASE = "prompt_changed_in_lease";

/** The job's last error after a release or an ended attempt for a changed prompt. */
const CHANGED_BEFORE = new Set([`released: ${PROMPT_CHANGED_IN_LEASE}`, PROMPT_CHANGED_IN_LEASE]);

/** Checks a fit's completion against the row its lease token matched: releases it when the rebuilt prompt is not the one handed out, or ends the attempt when its previous lease ended so too; refuses an output the payload's fit schema does not accept once its over-long citation lists are trimmed. */
export function prepareQualifyFit(
  job: {
    payload: unknown;
    leaseLlm: unknown;
    leasePromptSha256: string | null;
    lastError: string | null;
  },
  result: unknown,
  onTrim: (trimmed: number) => void = () => {},
): PreparedFit | { release: typeof PROMPT_CHANGED_IN_LEASE } | { invalid: string } {
  const changed =
    job.lastError !== null && CHANGED_BEFORE.has(job.lastError)
      ? { invalid: PROMPT_CHANGED_IN_LEASE }
      : ({ release: PROMPT_CHANGED_IN_LEASE } as const);
  const lease = LeaseLlmSchema.safeParse(job.leaseLlm);
  if (!lease.success || job.leasePromptSha256 === null) return changed;
  if (lease.data.promptVersion !== QUALIFY_PROMPT_VERSION) return changed;
  const payload = JOBS.qualify_fit.payload.safeParse(job.payload);
  if (!payload.success) return { invalid: payload.error.message };
  const { system, user } = buildQualifyPrompt(payload.data, lease.data);
  const sha256 = promptSha256({ system, user });
  if (sha256 !== job.leasePromptSha256) return changed;
  const parsed = JOBS.qualify_fit.result.safeParse(stripNul(result));
  if (!parsed.success) return { invalid: parsed.error.message };
  const normalized = normalizeFitOutput(
    parsed.data.output,
    payload.data.service.targetSignals.length,
  );
  if (normalized.trimmed > 0) onTrim(normalized.trimmed);
  const output = qualifyOutputSchema(payload.data).safeParse(normalized.output);
  if (!output.success) return { invalid: output.error.message };
  return { llm: lease.data, prompt: { system, user, sha256 }, output: output.data };
}
