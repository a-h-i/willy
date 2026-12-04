import type { Rule } from "./rules";

export const TRAITS = [
  "seniorEngLead",
  "builtOnNoCode",
  "usesLlmApis",
  "compliance",
  "incidents",
  "stage",
  "raisedRecently",
  "aiSpend",
] as const;
export type TraitName = (typeof TRAITS)[number];

const TRI_STATE = ["yes", "no", "unknown"] as const;

export const TRAIT_MENU: Record<
  TraitName,
  { label: string; values: readonly string[]; list: boolean; means: string }
> = {
  seniorEngLead: {
    label: "Senior engineering lead",
    values: TRI_STATE,
    list: false,
    means: "A CTO, VP or head of engineering is named",
  },
  builtOnNoCode: {
    label: "No-code or AI-builder product",
    values: TRI_STATE,
    list: false,
    means: "Product built on Bubble, Webflow, Lovable, Bolt, Retool or similar",
  },
  usesLlmApis: {
    label: "Uses LLM APIs",
    values: TRI_STATE,
    list: false,
    means: "Product calls OpenAI, Anthropic, Gemini or similar models",
  },
  compliance: {
    label: "Compliance pressure",
    values: ["soc2", "iso27001", "gdpr_dpa", "enterprise"],
    list: true,
    means: "Each named pressure with a source; empty when none found",
  },
  incidents: {
    label: "Outages or incidents",
    values: TRI_STATE,
    list: false,
    means: "Public outages, status-page incidents or scaling pains",
  },
  stage: {
    label: "Stage",
    values: [
      "bootstrapped",
      "pre_seed",
      "seed",
      "series_a",
      "series_b_plus",
      "public",
      "acquired",
      "unknown",
    ],
    list: false,
    means: "Latest known funding stage",
  },
  raisedRecently: {
    label: "Raised recently",
    values: TRI_STATE,
    list: false,
    means: "A raise announced in the last 18 months",
  },
  aiSpend: {
    label: "AI spend signals",
    values: TRI_STATE,
    list: false,
    means: "Visible spend on AI: inference or GPU costs, AI hiring, AI features at scale",
  },
};

export const isTraitName = (name: string): name is TraitName => Object.hasOwn(TRAIT_MENU, name);

/** Whether `answer` is one of the trait's values. */
export const isTraitAnswer = (trait: TraitName, answer: string): boolean =>
  TRAIT_MENU[trait].values.includes(answer);

export type TraitFields = { [K in TraitName]: K extends "compliance" ? string[] : string };

/** A company's trait fields from its trait signals: `unknown`, or an empty list, where none was found. */
export function traitFields(signals: { type: string; value: unknown }[]): TraitFields {
  const fields = Object.fromEntries(
    TRAITS.map((t) => [t, TRAIT_MENU[t].list ? [] : "unknown"]),
  ) as unknown as TraitFields;
  for (const s of signals) {
    if (s.type !== "trait") continue;
    const { trait, answer } = s.value as { trait: string; answer: string };
    if (!isTraitName(trait)) continue;
    if (trait === "compliance") fields.compliance.push(answer);
    else fields[trait] = answer;
  }
  fields.compliance.sort();
  return fields;
}

const NAMES = TRAITS.join("|");
const FACT_READS = new RegExp(
  `\\bcompany\\s*(?:\\.\\s*(?:${NAMES})\\b|\\[\\s*["'](?:${NAMES})["']\\s*\\])`,
);
const SIGNAL_READS =
  /\bs\s*\.\s*value\s*(?:\.\s*(?:trait|answer)\b|\[\s*["'](?:trait|answer)["']\s*\])|["']trait["']/;

/** Whether a rule reads a trait: a fact rule naming a trait field, or a signal rule naming the trait signal. */
export function readsTraits(rule: Rule): boolean {
  return rule.kind === "fact" ? FACT_READS.test(rule.expr) : SIGNAL_READS.test(rule.filter);
}
