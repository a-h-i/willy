import { z } from "zod";
import {
  type Connector,
  type ConnectorFactory,
  type JsonRequest,
  LlmOutputError,
} from "./provider";

export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

const NUM_CTX = 32_768;

export interface OllamaConfig {
  baseUrl?: string;
  fetch?: typeof fetch;
  keepAlive?: string;
  timeoutMs?: number;
}

const TagsSchema = z.object({ models: z.array(z.object({ name: z.string() })) });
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

    /** One chat call constrained by `format`; the answer parsed as JSON. */
    const chat = async (req: JsonRequest): Promise<unknown> => {
      const res = await doFetch(`${baseUrl}/api/chat`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        signal: AbortSignal.any([req.signal, AbortSignal.timeout(opts.timeoutMs ?? 900_000)]),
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
        return body.models.map((m) => m.name);
      },

      generateJson(req) {
        return chat(req);
      },
    };
  };
