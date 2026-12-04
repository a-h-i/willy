import type { LlmOptions } from "@willy/shared";
import { z } from "zod";
import { type GenerateRequest, LlmOutputError, type LlmProvider } from "./provider";

export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";

export interface OllamaOptions {
  baseUrl: string;
  fetch?: typeof fetch;
  keepAlive?: string;
  timeoutMs?: number;
}

const TagsSchema = z.object({ models: z.array(z.object({ name: z.string() })) });
const ChatSchema = z.object({ message: z.object({ content: z.string() }) });

export function ollamaProvider(opts: OllamaOptions): LlmProvider {
  const doFetch = opts.fetch ?? fetch;
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");

  const call = async (path: string, init: RequestInit) => {
    const res = await doFetch(`${baseUrl}${path}`, { ...init, redirect: "error" });
    if (res.ok) return res.json();
    throw new Error(`ollama ${path} returned ${res.status}: ${await res.text()}`);
  };

  /** One chat call constrained by `format`; the answer parsed as JSON. */
  const chat = async (req: {
    model: string;
    options: LlmOptions;
    system: string;
    prompt: string;
    format: unknown;
    signal: AbortSignal;
  }): Promise<unknown> => {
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
        format: req.format,
        stream: false,
        think: false,
        keep_alive: opts.keepAlive ?? "30m",
        options: { temperature: req.options.temperature, num_ctx: req.options.numCtx },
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

    async generate<T>(req: GenerateRequest<T>): Promise<T> {
      const output = await chat({ ...req, format: z.toJSONSchema(req.schema) });
      const parsed = req.schema.safeParse(output);
      if (!parsed.success) {
        throw new LlmOutputError(`model output does not match the schema: ${parsed.error.message}`);
      }
      return parsed.data;
    },

    generateJson(req) {
      return chat({ ...req, format: req.jsonSchema });
    },
  };
}
