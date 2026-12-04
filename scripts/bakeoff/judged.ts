// Fits each judged case on one provider and writes judged-baseline.json.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_LLM_OPTIONS, QUALIFY_PROMPT_VERSION } from "../../packages/shared/src/index";
import { runFitCase } from "../../packages/worker/src/bakeoff/fit";
import type { JudgedCase, JudgedFit } from "../../packages/worker/src/bakeoff/judged";
import { createCooldowns } from "../../packages/worker/src/cooldowns";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "../../packages/worker/src/llm/ollama";
import { createOpenAiLimiter, openaiProvider } from "../../packages/worker/src/llm/openai";
import type { LlmProvider } from "../../packages/worker/src/llm/provider";
import { parse } from "./args";

const { out, values } = parse(["arm", "provider", "model"], ["arm"]);
if (values.arm !== "baseline") throw new Error("--arm must be baseline");
const providerName = values.provider ?? "openai";
if (providerName !== "openai" && providerName !== "ollama")
  throw new Error("--provider is openai or ollama");
const model = values.model ?? "deepseek-flash";

function createProvider(): LlmProvider {
  if (providerName === "ollama") {
    return ollamaProvider({
      baseUrl: process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL,
      keepAlive: "10m",
    });
  }
  const baseUrl = process.env.WILLY_OPENAI_BASE_URL?.trim();
  const apiKey = process.env.WILLY_OPENAI_API_TOKEN?.trim();
  if (!baseUrl) throw new Error("WILLY_OPENAI_BASE_URL is required");
  if (!apiKey) throw new Error("WILLY_OPENAI_API_TOKEN is required");
  return openaiProvider({
    baseUrl,
    apiKey,
    limiter: createOpenAiLimiter({ rpm: null, rpd: null }),
    cooldowns: createCooldowns(),
  });
}

const provider = createProvider();
const dir = ".scratch/m6/bakeoff/judge";
const files = readdirSync(dir)
  .filter((f) => /^case-\d+\.json$/.test(f))
  .sort();
const signal = new AbortController().signal;
const fits: JudgedFit[] = [];
for (const file of files) {
  const c = JSON.parse(await Bun.file(join(dir, file)).text()) as JudgedCase;
  const r = await runFitCase(
    provider,
    {
      companyId: c.case,
      serviceId: c.case,
      domain: c.domain,
      service: c.service,
      dossier: c.dossier,
      v2Score: null,
    },
    { model, options: DEFAULT_LLM_OPTIONS },
    signal,
  );
  fits.push({
    case: c.case,
    ok: r.ok,
    score: r.score,
    disqualified: r.disqualified,
    error: r.error,
  });
  console.log(`${c.case} ${r.ok ? `score ${r.score}` : `failed: ${r.error}`}`);
}

const file = join(out, "judged-baseline.json");
await Bun.write(
  file,
  JSON.stringify(
    { provider: providerName, model, promptVersion: QUALIFY_PROMPT_VERSION, fits },
    null,
    2,
  ),
);
console.log(`wrote ${file}`);
