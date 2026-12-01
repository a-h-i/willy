import { loadConfig } from "./config";
import { handlers } from "./handlers";
import { basePromptsFor, withQualifyFit } from "./handlers/qualify-fit";
import { discoverLlm } from "./llm/capabilities";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "./llm/ollama";
import { runWorker } from "./runner";
import { discoverTools } from "./tools/discover";

const LLM_DISCOVERY_TIMEOUT_MS = 5000;

const ctl = new AbortController();
process.on("SIGINT", () => ctl.abort());
process.on("SIGTERM", () => ctl.abort());

const ollama = ollamaProvider({ baseUrl: process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL });
const [tools, models] = await Promise.all([
  discoverTools(process.env),
  discoverLlm(
    [ollama],
    AbortSignal.any([ctl.signal, AbortSignal.timeout(LLM_DISCOVERY_TIMEOUT_MS)]),
  ),
]);

const qualifyHandlers = withQualifyFit(handlers, { ollama }, models);
const outcome = await runWorker(loadConfig(), {
  signal: ctl.signal,
  handlers: qualifyHandlers,
  prompts: basePromptsFor(qualifyHandlers),
  extraCapabilities: [...tools, ...models],
});
process.exit(outcome === "unauthorized" ? 1 : 0);
