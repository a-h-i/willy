import {
  companyFacts,
  factSignalsOf,
  type LlmProviderName,
  modelRequirement,
  RESEARCH_PROMPT_VERSION,
  type ResearchPayload,
  researchPrompt,
} from "@willy/shared";
import { asc, eq } from "drizzle-orm";
import { companySources, services } from "../db/schema";
import { enqueueStep } from "../flows/enqueue";
import type { Tx } from "../jobs/queue";
import { promptSha256 } from "../qualify/lease-prompt";
import { unflaggedSignals } from "../rules/evaluate";

/** Queues the company's research step on the model's search capability, with the prompt built now from its merged facts and the active services; false when one is already active. */
export async function queueResearch(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  model: { provider: LlmProviderName; model: string },
  now: Date,
  priority: number,
  holdsFits = true,
): Promise<boolean> {
  const requirement = modelRequirement(model.provider, model.model);
  if (requirement === null) throw new Error(`invalid research model ${model.provider}`);
  const sources = await tx
    .select({ facts: companySources.facts })
    .from(companySources)
    .where(eq(companySources.companyId, company.id));
  const active = await tx
    .select({
      slug: services.slug,
      pitch: services.pitch,
      targetSignals: services.targetSignals,
    })
    .from(services)
    .where(eq(services.active, true))
    .orderBy(asc(services.slug));
  const facts = companyFacts(sources, factSignalsOf(await unflaggedSignals(tx, company.id)));
  const prompt = researchPrompt({
    name: company.name,
    domain: company.domain,
    facts,
    services: active,
  });
  const payload: ResearchPayload = {
    model: { provider: model.provider, model: model.model },
    prompt: { version: RESEARCH_PROMPT_VERSION, ...prompt },
    promptHash: promptSha256(prompt),
    serviceSlugs: active.map((s) => s.slug),
    holdsFits,
  };
  return enqueueStep(tx, company, "research", "research", payload, now, {
    requires: [`${requirement}:search`],
    priority,
  });
}
