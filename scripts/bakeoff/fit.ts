// Runs every exported fit against the local Ollama with one model and context size.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  caseId,
  type FitCase,
  type FitRun,
  runFitCase,
} from "../../packages/worker/src/bakeoff/fit";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "../../packages/worker/src/llm/ollama";
import { parse } from "./args";

const { out, values } = parse(
  ["model", "num-ctx", "kv", "label"],
  ["model", "num-ctx", "kv", "label"],
);
const model = String(values.model);
const label = String(values.label);
const kvCache = String(values.kv);
const numCtx = Number(values["num-ctx"]);
if (!["f16", "q8_0", "q4_0"].includes(kvCache)) throw new Error("--kv must be f16, q8_0 or q4_0");
if (!Number.isInteger(numCtx)) throw new Error("--num-ctx must be an integer");

interface PsResponse {
  models: { name: string; size: number; size_vram: number }[];
}

const baseUrl = process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL;
const cases = JSON.parse(await Bun.file(join(out, "fits-input.json")).text()) as FitCase[];

async function psModels(): Promise<PsResponse["models"]> {
  return ((await (await fetch(`${baseUrl}/api/ps`)).json()) as PsResponse).models;
}

/** Unloads every loaded model and waits until none is left. */
async function unloadAll(): Promise<void> {
  for (const m of await psModels()) {
    await fetch(`${baseUrl}/api/generate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: m.name, keep_alive: 0 }),
    });
  }
  for (let i = 0; i < 60; i++) {
    if ((await psModels()).length === 0) return;
    await Bun.sleep(1000);
  }
  throw new Error("models are still loaded after 60 s");
}

let lastPromptTokens: number | undefined;
const recordingFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const res = await fetch(input, init);
  if (res.ok && String(input).endsWith("/api/chat")) {
    const body = (await res.clone().json()) as { prompt_eval_count?: number };
    lastPromptTokens = body.prompt_eval_count;
  }
  return res;
}) as typeof fetch;
const provider = ollamaProvider({ baseUrl, fetch: recordingFetch, keepAlive: "10m" });

async function loadedModel(): Promise<FitRun["loaded"]> {
  const models = await psModels();
  const m = models.find((p) => p.name === model);
  return m ? { sizeBytes: m.size, vramBytes: m.size_vram } : null;
}

/** Used VRAM in MB from a read-only `amd-smi metric` query; null when it cannot be read. */
async function vramUsedMb(): Promise<number | null> {
  try {
    const proc = Bun.spawn(["amd-smi", "metric", "--mem-usage", "--json"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await new Response(proc.stdout).text();
    if ((await proc.exited) !== 0) return null;
    const found: number[] = [];
    const walk = (node: unknown): void => {
      if (!node || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node)) {
        if (key === "used_vram" || key === "vram_used") {
          const v = value as { value?: number | string; unit?: string } | number | string;
          const raw = typeof v === "object" ? v.value : v;
          const n = Number(raw);
          if (Number.isFinite(n))
            found.push(typeof v === "object" && v.unit === "GB" ? n * 1024 : n);
        } else walk(value);
      }
    };
    walk(JSON.parse(text));
    return found.length ? Math.max(...found) : null;
  } catch {
    return null;
  }
}

let peakVramMb: number | null = null;
const sample = async () => {
  const used = await vramUsedMb();
  if (used !== null) peakVramMb = Math.max(peakVramMb ?? 0, used);
};
await unloadAll();
const timer = setInterval(sample, 2000);

const options = { temperature: 0, numCtx };
const results: FitRun["results"] = [];
let loaded: FitRun["loaded"] = null;
const signal = new AbortController().signal;
try {
  for (const c of cases) {
    lastPromptTokens = undefined;
    const r = await runFitCase(provider, c, { model, options }, signal);
    results.push({ ...r, promptTokens: lastPromptTokens });
    loaded = (await loadedModel()) ?? loaded;
    console.log(
      `${label} ${caseId(c)} ${r.ok ? `score ${r.score}` : `failed: ${r.error}`} ${r.seconds.toFixed(1)}s`,
    );
  }
} finally {
  clearInterval(timer);
}
await sample();

const run: FitRun = { label, model, numCtx, kvCache, results, loaded, peakVramMb };
mkdirSync(join(out, "runs"), { recursive: true });
await Bun.write(join(out, "runs", `${label}.json`), JSON.stringify(run, null, 2));
console.log(`wrote ${join(out, "runs", `${label}.json`)}`);
