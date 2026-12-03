import { createHash } from "node:crypto";
import {
  type BasePrompt,
  type FitGate,
  type FitSnapshot,
  flaggableKeys,
  GRANDFATHERED,
  type QualifyFitPayload,
  type QualifyFitResult,
} from "@willy/shared";

interface Cites {
  citationKeys: string[];
}

/** The first 16 hex characters of the template's SHA-256. */
export function promptHashOf(template: string): string {
  return createHash("sha256").update(template).digest("hex").slice(0, 16);
}

/** The lane a provider's models run in: Ollama locally, anything else remotely. */
export function laneOfProvider(provider: string): "local_llm" | "remote_llm" {
  return provider === "ollama" ? "local_llm" : "remote_llm";
}

/** The snapshot of a fit landing from a qualify_fit job; throws when the session reported no qualify prompt. */
export function buildSnapshot(input: {
  payload: QualifyFitPayload;
  result: QualifyFitResult;
  jobId: string;
  gate: FitGate;
  session: { prompts: BasePrompt[]; buildVersion: string };
  flags: Set<string>;
  fit: { rationale: Cites[]; disqualifiers: Cites[]; ratings: Cites[] | null };
  apiBuild: string;
}): FitSnapshot {
  const { payload, result, gate, session } = input;
  const prompt = session.prompts.find((p) => p.task === "qualify");
  if (!prompt) throw new Error(`job ${input.jobId}: its worker session reported no qualify prompt`);
  return {
    version: 1,
    trigger: payload.trigger ?? GRANDFATHERED,
    jobId: input.jobId,
    service: gate.service,
    dossier: payload.dossier,
    ruleResult: gate.ruleResult,
    llm: { provider: result.provider, model: result.model, fragments: result.fragments },
    lane: laneOfProvider(result.provider),
    promptVersion: result.promptVersion,
    promptHash: promptHashOf(prompt.template),
    workerBuild: session.buildVersion,
    apiBuild: input.apiBuild,
    flagged: flaggableKeys(input.fit, gate.ruleResult).filter((k) => input.flags.has(k)),
  };
}
