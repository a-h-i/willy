import Anthropic from "@anthropic-ai/sdk";
import { truncate } from "@willy/shared";
import { type Logger, silentLogger } from "@willy/shared/log";
import type { Cooldowns } from "../cooldowns";
import type { Limiter } from "../net/limits";
import { QuotaExhausted } from "../quota";
import { JSON_INSTRUCTION, LlmOutputError, type LlmProvider } from "./provider";
import { structuredSchema } from "./structured-schema";

const QUOTA = "llm:anthropic";
const BASE_URL = "https://api.anthropic.com";
const TIMEOUT_MS = 300_000;
const MAX_TOKENS = 16_000;
const MAX_ERROR_TEXT = 200;

export interface AnthropicDeps {
  apiKey: string;
  limiter: Limiter;
  cooldowns: Cooldowns;
  log?: Logger;
  baseURL?: string;
  timeoutMs?: number;
  now?: () => Date;
  /** The web search `max_uses` of one research call; 8 when absent. */
  maxUses?: number;
  /** Sees each response's usage as the API reports it. */
  onUsage?: (usage: Anthropic.Usage) => void;
}

/** A model id without a trailing `-YYYYMMDD` date. */
export const modelFamily = (id: string) => id.replace(/-\d{8}$/, "");

type ThinkingOff = Pick<Anthropic.MessageCreateParamsNonStreaming, "thinking"> & {
  effort?: "low";
};

/** The `thinking` and effort that turn a model's thinking off, or as far down as it goes. */
function thinkingOff(id: string, effortSupported: ReadonlyMap<string, boolean>): ThinkingOff {
  const family = modelFamily(id);
  if (family === "claude-opus-5-5" || /^claude-(fable|mythos)-5/.test(family)) {
    return { effort: "low" };
  }
  if (family === "claude-sonnet-5-5") return { thinking: { type: "between_tools" }, effort: "low" };
  if (family === "claude-haiku-5-5" || family === "claude-opus-5") {
    return { thinking: { type: "disabled" }, effort: "low" };
  }
  return effortSupported.get(id) ? { effort: "low" } : {};
}

/** Anthropic's Messages API through the official SDK: `generateJson` with structured outputs and a cached system prompt. */
export function anthropicProvider(deps: AnthropicDeps): LlmProvider {
  const client = new Anthropic({
    apiKey: deps.apiKey,
    authToken: null,
    baseURL: deps.baseURL ?? BASE_URL,
    maxRetries: 0,
    timeout: deps.timeoutMs ?? TIMEOUT_MS,
    logLevel: "off",
  });
  const log = deps.log ?? silentLogger;
  const effortSupported = new Map<string, boolean>();

  return {
    name: "anthropic",

    async listModels(signal) {
      const ids: string[] = [];
      for await (const model of client.models.list({}, { signal })) {
        if (!model.capabilities?.structured_outputs.supported) continue;
        effortSupported.set(model.id, model.capabilities.effort.supported);
        ids.push(model.id);
      }
      return ids;
    },

    async generate() {
      throw new Error("anthropic: not supported");
    },

    async generateJson(req) {
      if (deps.cooldowns.isCooling(QUOTA)) throw new QuotaExhausted(QUOTA);
      await deps.limiter.acquire(req.signal);
      const { effort, thinking } =
        req.thinking === false ? thinkingOff(req.model, effortSupported) : {};
      const res = await client.messages.create(
        {
          model: req.model,
          max_tokens: MAX_TOKENS,
          system: [{ type: "text", text: req.system, cache_control: { type: "ephemeral" } }],
          messages: [
            {
              role: "user",
              content: `${req.prompt}\n\n${JSON_INSTRUCTION}\n${JSON.stringify(req.jsonSchema)}`,
            },
          ],
          output_config: {
            format: { type: "json_schema", schema: structuredSchema(req.jsonSchema) },
            ...(effort && { effort }),
          },
          ...(thinking && { thinking }),
        },
        { signal: req.signal },
      );
      deps.cooldowns.succeeded(QUOTA);
      deps.onUsage?.(res.usage);
      if (res.stop_reason === "refusal") {
        log.debug(
          { model: req.model, category: res.stop_details?.category ?? null },
          "model refused",
        );
        throw new LlmOutputError("model refused");
      }
      if (res.stop_reason === "max_tokens") throw new LlmOutputError("answer cut at max_tokens");
      const texts = res.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
      if (texts.length === 0) throw new LlmOutputError("model answered with no text");
      const text = texts.join("");
      try {
        return JSON.parse(text);
      } catch {
        throw new LlmOutputError(`model output is not JSON: ${truncate(text, MAX_ERROR_TEXT)}`);
      }
    },
  };
}
