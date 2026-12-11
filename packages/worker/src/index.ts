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
import { loadTools } from "./plugins";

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

const { tools, leftOut } = await loadTools({
  config,
  robots: new RobotsCache(new RobotsClient(config.apiUrl, config.token)),
});
if (leftOut.length > 0) {
  logger.warn(
    { leftOut },
    `tools not offered: ${leftOut.map((t) => `${t.name} (needs ${t.needs})`).join("; ")}`,
  );
}

const outcome = await runHarness({
  apiUrl: config.apiUrl,
  token: config.token,
  instance: `${hostname()}:${process.pid}`,
  buildVersion: process.env.WILLY_BUILD_VERSION || version,
  lanes: config.lanes,
  tools,
  connectors,
  logger,
  signal: ctl.signal,
  httpTools: config.httpTools ?? undefined,
});
process.exit(outcome === "stopped" ? 0 : 1);
