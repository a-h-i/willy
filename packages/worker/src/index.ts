import { hostname } from "node:os";
import {
  anthropicConnector,
  type ConnectorFactory,
  deepseekConnector,
  geminiConnector,
  ollamaConnector,
  openaiConnector,
  runHarness,
} from "@willy/harness";
import { createLogger } from "@willy/shared/log";
import { version } from "../package.json";
import { configWarnings, loadConfig } from "./config";
import { RobotsCache } from "./net/robots";
import { RobotsClient } from "./net/robots-client";
import { willyTools } from "./plugins";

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

const connectors: ConnectorFactory[] = [
  ollamaConnector({ baseUrl: process.env.WILLY_OLLAMA_URL }),
  ...(config.openai
    ? [
        openaiConnector({
          baseUrl: config.openai.baseUrl,
          apiKey: config.openai.apiKey,
          limits: config.openai,
        }),
      ]
    : []),
  ...(config.deepseek
    ? [deepseekConnector({ apiKey: config.deepseek.token, limits: config.deepseek.models })]
    : []),
  ...(config.gemini
    ? [geminiConnector({ token: config.gemini.token, limits: config.gemini })]
    : []),
  ...(config.anthropic
    ? [anthropicConnector({ apiKey: config.anthropic.token, limits: config.anthropic })]
    : []),
];

const outcome = await runHarness({
  apiUrl: config.apiUrl,
  token: config.token,
  instance: `${hostname()}:${process.pid}`,
  buildVersion: process.env.WILLY_BUILD_VERSION || version,
  lanes: config.lanes,
  tools: await willyTools({
    config,
    robots: new RobotsCache(new RobotsClient(config.apiUrl, config.token)),
  }),
  connectors,
  logger,
  signal: ctl.signal,
});
process.exit(outcome === "stopped" ? 0 : 1);
