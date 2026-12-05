import { z } from "zod";
import { noNul } from "./accounts";
import { type Capability, CapabilitySchema } from "./capabilities";
import { numberBetween } from "./numbers";

export const FRAGMENT_MAX_CHARS = 2000;
export const MAX_FRAGMENTS = 10;
export const GUIDANCE_OPEN = "<guidance>";
export const GUIDANCE_CLOSE = "</guidance>";

export const BasePromptSchema = z.object({
  task: z
    .string()
    .regex(/^[a-z0-9_-]+$/)
    .max(50),
  version: z.string().min(1).max(50).check(noNul),
  template: z.string().max(20000).check(noNul),
});
export type BasePrompt = z.infer<typeof BasePromptSchema>;

export const FragmentSchema = z.string().max(FRAGMENT_MAX_CHARS);

export const LlmProviderNameSchema = z.enum([
  "ollama",
  "gemini",
  "openai",
  "deepseek",
  "anthropic",
]);
export type LlmProviderName = z.infer<typeof LlmProviderNameSchema>;

/** The providers whose models also answer with web search, announced as `llm:<provider>:<model>:search`. */
export const SEARCHING_PROVIDERS: ReadonlySet<LlmProviderName> = new Set(["deepseek", "anthropic"]);

/** The model fits run on, with the guidance fragment added to its prompt. */
export const FitModelSettingSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
  fragment: z
    .string()
    .trim()
    .max(FRAGMENT_MAX_CHARS)
    .refine(
      (f) => !/<\s*\/?\s*guidance\b[^>]*>/i.test(f),
      "fragment must not contain a guidance tag",
    )
    .default(""),
});
export type FitModelSetting = z.infer<typeof FitModelSettingSchema>;

/** The model the local facts tiers ask. */
export const FactsModelSettingSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
});
export type FactsModelSetting = z.infer<typeof FactsModelSettingSchema>;

/** The remote model that also reads a company's search results; null means no remote reader. */
export const FactsRemoteSettingSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
});
export type FactsRemoteSetting = z.infer<typeof FactsRemoteSettingSchema>;

/** The searching model that researches a company's web presence; null means research is off. */
export const ResearchModelSettingSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
});
export type ResearchModelSetting = z.infer<typeof ResearchModelSettingSchema>;

/** The model that reads a research brief into traits; unset means the research model. */
export const TraitsModelSettingSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
});
export type TraitsModelSetting = z.infer<typeof TraitsModelSettingSchema>;

const DEFAULT_FACTS_REMOTE: FactsRemoteSetting = {
  provider: "gemini",
  model: "gemini-3.5-flash-lite",
};

export const LlmSettingsSchema = z.object({
  fit: FitModelSettingSchema,
  facts: FactsModelSettingSchema.optional(),
  factsRemote: FactsRemoteSettingSchema.nullable().default(DEFAULT_FACTS_REMOTE),
  research: ResearchModelSettingSchema.nullable().default(null),
  traits: TraitsModelSettingSchema.optional(),
});
export type LlmSettings = z.infer<typeof LlmSettingsSchema>;

/** A change to the LLM settings: the keys present replace the stored ones, `factsRemote: null`, `research: null` or `traits: null` unsets it. */
export const LlmSettingsPatchSchema = z.object({
  fit: FitModelSettingSchema.optional(),
  facts: FactsModelSettingSchema.optional(),
  factsRemote: FactsRemoteSettingSchema.nullable().optional(),
  research: ResearchModelSettingSchema.nullable().optional(),
  traits: TraitsModelSettingSchema.nullable().optional(),
});
export type LlmSettingsPatch = z.infer<typeof LlmSettingsPatchSchema>;

/** The LLM settings with the facts model filled in. */
export const ResolvedLlmSettingsSchema = LlmSettingsSchema.extend({
  facts: FactsModelSettingSchema,
});
export type ResolvedLlmSettings = z.infer<typeof ResolvedLlmSettingsSchema>;

export const DEFAULT_LLM_SETTINGS: LlmSettings = {
  fit: { provider: "ollama", model: "qwen3:32b", fragment: "" },
  factsRemote: DEFAULT_FACTS_REMOTE,
  research: null,
};

/** The capability a worker offers for a model, or null when it is not a valid capability. */
export function modelCapability(provider: string, model: string): Capability | null {
  const kind = provider.toLowerCase();
  if (kind !== "ollama" && (model.includes(":") || model !== model.toLowerCase())) return null;
  const name = model.toLowerCase();
  const tagged = kind === "ollama" && !name.includes(":") ? `${name}:latest` : name;
  const cap = `llm:${kind}:${tagged}`;
  return CapabilitySchema.safeParse(cap).success ? cap : null;
}

/** The capability a job on this model requires: the model's own; null when the name is invalid. */
export function modelRequirement(provider: LlmProviderName, model: string): Capability | null {
  return modelCapability(provider, model);
}

/** The capability a research job on this model requires: the model's own plus `:search`; null when the name is invalid or the provider offers no search. */
export function researchRequirement(setting: ResearchModelSetting): Capability | null {
  if (!SEARCHING_PROVIDERS.has(setting.provider)) return null;
  const capability = modelRequirement(setting.provider, setting.model);
  if (capability === null) return null;
  const searching = `${capability}:search`;
  return CapabilitySchema.safeParse(searching).success ? searching : null;
}

/** The model traits run on: the traits setting, else the research model; null when research is off. */
export function traitsModel(
  settings: Pick<LlmSettings, "research" | "traits">,
): { provider: LlmProviderName; model: string } | null {
  const { research, traits } = settings;
  const model = traits ?? research;
  return research === null || model === null || model === undefined
    ? null
    : { provider: model.provider, model: model.model };
}

/** A model a live worker session offers; `search` when one also offers it with web search. */
export const OfferedModelSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string(),
  search: z.boolean(),
});
export type OfferedModel = z.infer<typeof OfferedModelSchema>;

export const LlmTaskSchema = z.enum(["qualify"]);
export type LlmTask = z.infer<typeof LlmTaskSchema>;

/** The capability a queued job of this LLM task requires. */
export function llmTaskRequirement(task: LlmTask): Capability {
  return `llm:${task}`;
}

export const LlmOptionsSchema = z.object({
  temperature: numberBetween(0, 2),
  numCtx: numberBetween(8192, 262144, { whole: true }),
});
export type LlmOptions = z.infer<typeof LlmOptionsSchema>;

export const DEFAULT_LLM_OPTIONS: LlmOptions = { temperature: 0, numCtx: 16384 };

/** The model an `llm_extract` step runs on, fixed when it is queued. */
export const ExtractModelSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string().min(1).max(200),
  options: LlmOptionsSchema,
});
export type ExtractModel = z.infer<typeof ExtractModelSchema>;

/** What a claim fixes for every fit it leases: the model, its options and what the prompt is built with. */
export const LeaseLlmSchema = z.object({
  provider: LlmProviderNameSchema,
  model: z.string(),
  options: LlmOptionsSchema,
  fragments: z.array(FragmentSchema).max(MAX_FRAGMENTS),
  promptVersion: z.string(),
});
export type LeaseLlm = z.infer<typeof LeaseLlmSchema>;

/** The model call a leased job hands the worker to send as it is. */
export const LlmRequestSchema = z.object({
  provider: LeaseLlmSchema.shape.provider,
  model: z.string(),
  options: LlmOptionsSchema,
  system: z.string(),
  user: z.string(),
  jsonSchema: z.record(z.string(), z.unknown()),
});
export type LlmRequest = z.infer<typeof LlmRequestSchema>;

export const LlmStatusSchema = z.object({
  fit: z.object({
    model: z.string(),
    queuedFits: z.number().int(),
    offeredBy: z.number().int(),
  }),
});
export type LlmStatus = z.infer<typeof LlmStatusSchema>;
