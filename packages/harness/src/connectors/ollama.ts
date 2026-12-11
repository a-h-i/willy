import { z } from "zod";
import {
  type Connector,
  type ConnectorFactory,
  type JsonRequest,
  LlmOutputError,
} from "./provider";

export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

const NUM_CTX = 32_768;
const SHOW_TIMEOUT_MS = 2000;

export interface OllamaConfig {
  baseUrl?: string;
  fetch?: typeof fetch;
  keepAlive?: string;
  timeoutMs?: number;
  /** How long one model's `/api/show` may take before the model is offered without it. */
  showTimeoutMs?: number;
}

const TagsSchema = z.object({ models: z.array(z.object({ name: z.string() })) });
const ShowSchema = z.object({ capabilities: z.array(z.string()).optional() });
const ChatSchema = z.object({ message: z.object({ content: z.string() }) });

/** The Ollama connector: `listModels` and `generateJson` through `/api/chat`, thinking off, a context of 32768 tokens. */
export const ollamaConnector =
  (opts: OllamaConfig = {}): ConnectorFactory =>
  (): Connector => {
    const doFetch = opts.fetch ?? fetch;
    const baseUrl = (opts.baseUrl ?? DEFAULT_OLLAMA_URL).replace(/\/+$/, "");

    const call = async (path: string, init: RequestInit) => {
      const res = await doFetch(`${baseUrl}${path}`, { ...init, redirect: "error" });
      if (res.ok) return res.json();
      throw new Error(`ollama ${path} returned ${res.status}: ${await res.text()}`);
    };

    /** Whether a model can answer: its `capabilities` include "completion"; no capabilities, or a failed or slow lookup, counts as yes. */
    const completes = async (model: string, signal: AbortSignal): Promise<boolean> => {
      try {
        const body = ShowSchema.parse(
          await call("/api/show", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model }),
            signal: AbortSignal.any([
              signal,
              AbortSignal.timeout(opts.showTimeoutMs ?? SHOW_TIMEOUT_MS),
            ]),
          }),
        );
        return body.capabilities?.includes("completion") ?? true;
      } catch {
        if (signal.aborted) throw signal.reason;
        return true;
      }
    };

    /** One chat call constrained by `format`; the answer parsed as JSON. */
    const chat = async (req: JsonRequest): Promise<unknown> => {
      const res = await doFetch(`${baseUrl}/api/chat`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(opts.timeoutMs ?? 900_000)]),
        // No byte arrives before the whole answer: Bun's idle timeout would cut a long one.
        timeout: false,
        body: JSON.stringify({
          model: req.model,
          messages: [
            { role: "system", content: req.system },
            { role: "user", content: req.prompt },
          ],
          format: req.jsonSchema,
          stream: false,
          think: false,
          keep_alive: opts.keepAlive ?? "30m",
          options: { temperature: req.temperature ?? 0, num_ctx: NUM_CTX },
        }),
      });
      if (res.status === 404) throw new Error(`model_not_found: ${req.model}`);
      if (!res.ok) throw new Error(`ollama /api/chat returned ${res.status}: ${await res.text()}`);
      const content = ChatSchema.parse(await res.json()).message.content;
      try {
        return JSON.parse(content);
      } catch {
        throw new LlmOutputError(`model output is not JSON: ${content.slice(0, 200)}`);
      }
    };

    return {
      name: "ollama",

      async listModels(signal) {
        const body = TagsSchema.parse(await call("/api/tags", { signal }));
        const offered = await Promise.all(body.models.map((m) => completes(m.name, signal)));
        return body.models.map((m) => m.name).filter((_, i) => offered[i]);
      },

      generateJson(req) {
        return chat(req);
      },
    };
  };
