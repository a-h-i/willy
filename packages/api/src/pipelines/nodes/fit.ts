import { ServiceSlugSchema } from "@willy/shared";
import type { StepCall } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { services } from "../../db/schema";
import { type NodeContext, registerNodeType } from "../../engine";
import { ConnectorListSchema } from "../../engine/nodes/llm";
import {
  buildDossier,
  FIT_FINDING_MAP,
  fitOutputSchema,
  fitPrompt,
  fitSystem,
} from "../prompts/fit";
import { ruleHitsFor } from "./rule";

const FitConfigSchema = z.object({
  service: ServiceSlugSchema,
  connectors: ConnectorListSchema,
  guidance: z.string().max(2000).optional(),
});
type FitConfig = z.infer<typeof FitConfigSchema>;

/** The model call judging the service against the company's dossier; null when the service is missing, inactive or disqualified by a rule. */
async function buildFit(ctx: NodeContext<FitConfig>): Promise<StepCall | null> {
  const { service: slug, connectors, guidance } = ctx.node.config;
  const [service] = await ctx.tx
    .select({
      slug: services.slug,
      name: services.name,
      pitch: services.pitch,
      targetSignals: services.targetSignals,
      disqualifiers: services.disqualifiers,
      active: services.active,
    })
    .from(services)
    .where(eq(services.slug, slug));
  if (!service?.active) return null;
  const hits = ruleHitsFor(await ctx.results(), slug);
  if (hits.some((hit) => hit.effect.kind === "disqualify")) return null;
  const company = await ctx.identity();
  if (!company) throw new Error("a fit needs a company");
  const dossier = buildDossier((await ctx.view()).findings);
  const url = `https://${company.domain}`;
  return {
    kind: "llm",
    connectors,
    system: fitSystem(guidance, service.targetSignals.length > 0),
    prompt: fitPrompt(service, company, dossier),
    outputSchema: fitOutputSchema({
      service: slug,
      url,
      refs: dossier.refs,
      targets: service.targetSignals.length,
    }),
    findingMap: FIT_FINDING_MAP,
  };
}

registerNodeType(
  {
    type: "fit",
    label: "Fit",
    configSchema: FitConfigSchema,
    inPorts: ["in"],
    outPorts: () => ["out"],
    execution: "step",
  },
  buildFit,
);
