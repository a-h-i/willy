import { createLogger } from "@willy/shared/log";
import { ApiClient } from "./client";
import { loadConfig } from "./config";
import { createCooldowns } from "./cooldowns";
import { handlers } from "./handlers";
import { basePromptsFor, withQualifyFit } from "./handlers/qualify-fit";
import { discoverLlm } from "./llm/capabilities";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "./llm/ollama";
import { quotaReport, sendReports, startupReports } from "./report";
import { runWorker } from "./runner";
import { discoverTools } from "./tools/discover";

const LLM_DISCOVERY_TIMEOUT_MS = 5000;

const config = loadConfig();
const logger = createLogger({
  service: "willy-worker",
  level: config.logLevel,
  pretty: config.logPretty,
});

const ctl = new AbortController();
process.on("SIGINT", () => ctl.abort());
process.on("SIGTERM", () => ctl.abort());

const ollama = ollamaProvider({ baseUrl: process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL });
const [tools, llm] = await Promise.all([
  discoverTools(process.env),
  discoverLlm(
    [ollama],
    AbortSignal.any([ctl.signal, AbortSignal.timeout(LLM_DISCOVERY_TIMEOUT_MS)]),
    logger,
  ),
]);

const reporter = new ApiClient(config.apiUrl, config.token);
await sendReports(reporter, startupReports(tools, llm), logger, { signal: ctl.signal });

const cooldowns = createCooldowns({
  log: logger,
  onStart: (e) => void sendReports(reporter, [quotaReport(e)], logger, { signal: ctl.signal }),
});

const qualifyHandlers = withQualifyFit(handlers, { ollama }, llm.capabilities);
const outcome = await runWorker(config, {
  logger,
  signal: ctl.signal,
  handlers: qualifyHandlers,
  prompts: basePromptsFor(qualifyHandlers),
  extraCapabilities: [...tools.capabilities, ...llm.capabilities],
  cooldowns,
});
process.exit(outcome === "unauthorized" ? 1 : 0);
