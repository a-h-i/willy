// Runs one facts tier over every exported company and writes runs/facts-<label>.json.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_LLM_OPTIONS,
  type ExtractModel,
  FactsProviderNameSchema,
  type SearchTavilyResult,
} from "../../packages/shared/src/index";
import {
  type FactsCase,
  runTier,
  searchDocumentsOf,
  type TierRun,
} from "../../packages/worker/src/bakeoff/facts";
import { createCooldowns } from "../../packages/worker/src/cooldowns";
import { createGeminiLimiter, geminiProvider } from "../../packages/worker/src/llm/gemini";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "../../packages/worker/src/llm/ollama";
import type { LlmProvider } from "../../packages/worker/src/llm/provider";
import { parse } from "./args";

const { out, values } = parse(["tier", "provider", "model", "label"], ["tier", "label"]);
const tier = FactsProviderNameSchema.parse(values.tier);
const label = String(values.label);
if (!/^[a-z0-9][a-z0-9._-]*$/i.test(label)) throw new Error("--label must be a plain file name");
const needsModel = tier === "search-remote" || tier === "search-local" || tier === "pages";
const provider = (values.provider ?? (tier === "search-remote" ? "gemini" : "ollama")) as string;
if (provider !== "ollama" && provider !== "gemini")
  throw new Error("--provider is ollama or gemini");
if (needsModel && !values.model) throw new Error(`--model is required for the ${tier} tier`);
const model: ExtractModel | null = needsModel
  ? { provider, model: String(values.model), options: DEFAULT_LLM_OPTIONS }
  : null;

let lastPromptTokens: number | undefined;
const recordingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const res = await fetch(input, init);
  const target = String(input);
  if (res.ok && (target.endsWith("/api/chat") || target.includes(":generateContent"))) {
    const body = (await res.clone().json()) as {
      prompt_eval_count?: number;
      usageMetadata?: { promptTokenCount?: number };
    };
    lastPromptTokens = body.prompt_eval_count ?? body.usageMetadata?.promptTokenCount;
  }
  return res;
}) as typeof fetch;

const providers: Record<string, LlmProvider> = {};
if (model?.provider === "ollama") {
  providers.ollama = ollamaProvider({
    baseUrl: process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL,
    fetch: recordingFetch,
    keepAlive: "10m",
  });
}
if (model?.provider === "gemini") {
  const token = process.env.WILLY_GEMINI_API_TOKEN?.trim();
  if (!token) throw new Error("WILLY_GEMINI_API_TOKEN is required");
  providers.gemini = geminiProvider({
    token,
    limiter: createGeminiLimiter({ rpm: 10, rpd: null }),
    cooldowns: createCooldowns(),
    fetch: recordingFetch,
  });
}

let cases = JSON.parse(await Bun.file(join(out, "facts-companies.json")).text()) as FactsCase[];
if (tier === "search-remote" || tier === "search-local") {
  const frozen = JSON.parse(await Bun.file(join(out, "facts-search.json")).text()) as {
    domain: string;
    results: SearchTavilyResult["results"];
  }[];
  const byDomain = new Map(frozen.map((e) => [e.domain, e.results]));
  cases = cases.map((c) => ({
    ...c,
    searchDocuments: searchDocumentsOf(byDomain.get(c.domain) ?? [], c.domain),
  }));
}
if (tier === "site") cases = cases.filter((c) => c.hasSiteData !== false);
if (tier === "pages") cases = cases.filter((c) => c.siteDocuments.length > 0);
if (tier === "search-remote" || tier === "search-local") {
  cases = cases.filter((c) => c.searchDocuments.length > 0);
}
console.log(`${cases.length} companies to run`);

const signal = new AbortController().signal;
const results: TierRun["results"] = [];
for (const c of cases) {
  lastPromptTokens = undefined;
  const r = await runTier(tier, c, model, { providers, fetch, signal });
  results.push({ ...r, promptTokens: lastPromptTokens });
  console.log(
    `${label} ${c.domain} ${r.ok ? `${r.findings.length} findings, ${r.rejected} rejected` : "failed"} ${r.seconds.toFixed(1)}s`,
  );
}

const run: TierRun = {
  label,
  tier,
  model: model?.model ?? null,
  ...(model ? { provider: model.provider } : {}),
  results,
};
mkdirSync(join(out, "runs"), { recursive: true });
await Bun.write(join(out, "runs", `facts-${label}.json`), JSON.stringify(run, null, 2));
console.log(`wrote ${join(out, "runs", `facts-${label}.json`)}`);
