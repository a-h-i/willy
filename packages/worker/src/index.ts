import { hostname } from "node:os";
import type { WorkerReport } from "@willy/shared";
import { createLogger } from "@willy/shared/log";
import { version } from "../package.json";
import { configWarnings, loadConfig } from "./config";
import { createCooldowns } from "./cooldowns";
import { handlers, stepCapabilities, withSteps } from "./handlers";
import { basePromptsFor, withQualifyFit } from "./handlers/qualify-fit";
import { anthropicProvider, createAnthropicLimiter } from "./llm/anthropic";
import { discoverLlm } from "./llm/capabilities";
import { createGeminiLimiter, geminiProvider } from "./llm/gemini";
import { DEFAULT_OLLAMA_URL, ollamaProvider } from "./llm/ollama";
import { createOpenAiLimiter, deepseekProvider, openaiProvider } from "./llm/openai";
import { cooldownReport, startupReports } from "./report";
import { runWorker } from "./runner";
import { discoverTools } from "./tools/discover";

const LLM_DISCOVERY_TIMEOUT_MS = 5000;

const config = loadConfig();
const logger = createLogger({
  service: "willy-worker",
  level: config.logLevel,
  pretty: config.logPretty,
});

for (const warning of configWarnings(config)) logger.warn(warning);

const ctl = new AbortController();
process.on("SIGINT", () => ctl.abort());
process.on("SIGTERM", () => ctl.abort());

let report: (r: WorkerReport) => Promise<void> = async () => {};
const cooldowns = createCooldowns({
  log: logger,
  onStart: (e) => void report(cooldownReport(e)),
});

const ollama = ollamaProvider({ baseUrl: process.env.WILLY_OLLAMA_URL ?? DEFAULT_OLLAMA_URL });
const openai = config.openai
  ? openaiProvider({
      baseUrl: config.openai.baseUrl,
      apiKey: config.openai.apiKey,
      limiter: createOpenAiLimiter({ rpm: config.openai.rpm, rpd: config.openai.rpd }),
      cooldowns,
      log: logger,
    })
  : null;
const deepseek = config.deepseek
  ? deepseekProvider({
      apiKey: config.deepseek.token,
      limiter: createOpenAiLimiter(config.deepseek.models, undefined, "llm:deepseek"),
      cooldowns,
      log: logger,
    })
  : null;
const gemini = config.gemini
  ? geminiProvider({
      token: config.gemini.token,
      limiter: createGeminiLimiter(config.gemini),
      cooldowns,
    })
  : null;
const anthropic = config.anthropic
  ? anthropicProvider({
      apiKey: config.anthropic.token,
      limiter: createAnthropicLimiter({ rpm: config.anthropic.rpm, rpd: config.anthropic.rpd }),
      cooldowns,
      log: logger,
    })
  : null;
const [tools, llm] = await Promise.all([
  discoverTools(process.env),
  discoverLlm(
    [
      ollama,
      ...(openai ? [openai] : []),
      ...(deepseek ? [deepseek] : []),
      ...(gemini ? [gemini] : []),
      ...(anthropic ? [anthropic] : []),
    ],
    AbortSignal.any([ctl.signal, AbortSignal.timeout(LLM_DISCOVERY_TIMEOUT_MS)]),
    logger,
  ),
]);

const providers = {
  ollama,
  ...(openai && { openai }),
  ...(deepseek && { deepseek }),
  ...(gemini && { gemini }),
  ...(anthropic && { anthropic }),
};
const qualifyHandlers = withQualifyFit(
  withSteps(handlers, {
    cooldowns,
    deepseek: config.deepseek,
    tavily: config.tavily,
    providers,
    embed: config.embed
      ? { cacheDir: config.cacheDir, signal: ctl.signal, log: (msg) => logger.info(msg) }
      : undefined,
  }),
  providers,
  [...llm.capabilities, ...stepCapabilities({ ...config, llm: llm.capabilities })],
);
const outcome = await runWorker(config, {
  logger,
  signal: ctl.signal,
  handlers: qualifyHandlers,
  prompts: basePromptsFor(),
  extraCapabilities: [
    ...tools.capabilities,
    ...llm.capabilities,
    ...stepCapabilities({ ...config, llm: llm.capabilities }),
  ],
  cooldowns,
  instance: `${hostname()}:${process.pid}`,
  buildVersion: process.env.WILLY_BUILD_VERSION || version,
  startupReports: startupReports(tools, llm),
  bindReport: (send) => {
    report = send;
  },
});
process.exit(outcome === "stopped" ? 0 : 1);
