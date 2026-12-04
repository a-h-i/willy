import { createHash } from "node:crypto";
import {
  type FitGate,
  type FitSnapshotV2,
  flaggableKeys,
  GRANDFATHERED,
  type QualifyFitPayload,
  qualifyRecipe,
} from "@willy/shared";
import type { PreparedFit } from "./prepare";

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

/** The snapshot of a fit landing from a qualify_fit job, with the lease's model and the exact prompt it was sent. */
export function buildSnapshot(input: {
  payload: QualifyFitPayload;
  prepared: PreparedFit;
  jobId: string;
  gate: FitGate;
  session: { buildVersion: string };
  flags: ReadonlySet<string>;
  fit: { rationale: Cites[]; disqualifiers: Cites[]; ratings: Cites[] | null };
  apiBuild: string;
}): FitSnapshotV2 {
  const { payload, prepared, gate } = input;
  const { provider, model, fragments, options, promptVersion } = prepared.llm;
  return {
    version: 2,
    trigger: payload.trigger ?? GRANDFATHERED,
    jobId: input.jobId,
    service: gate.service,
    dossier: payload.dossier,
    ruleResult: gate.ruleResult,
    llm: { provider, model, fragments, options },
    lane: laneOfProvider(provider),
    promptVersion,
    promptHash: promptHashOf(qualifyRecipe().template),
    prompt: prepared.prompt,
    workerBuild: input.session.buildVersion,
    apiBuild: input.apiBuild,
    flagged: flaggableKeys(input.fit, gate.ruleResult).filter((k) => input.flags.has(k)),
    ...(payload.research ? { research: payload.research } : {}),
  };
}
