import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { discoverLlm } from "../src/llm/capabilities";
import { ollamaProvider } from "../src/llm/ollama";
import { LlmOutputError } from "../src/llm/provider";

type Call = { url: string; init: RequestInit };

function fakeFetch(reply: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const doFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} };
    calls.push(call);
    return reply(call);
  }) as typeof fetch;
  return { calls, doFetch };
}

const chatReply = (content: string) => Response.json({ message: { role: "assistant", content } });

const Verdict = z.object({ rationale: z.string(), score: z.number() });
const request = (signal = new AbortController().signal) => ({
  model: "qwen3:32b",
  system: "You judge fit.",
  prompt: "Loman Supply Co sells to New England.",
  schema: Verdict,
  options: { temperature: 0, numCtx: 16384 },
  signal,
});

describe("ollama provider", () => {
  test("chat request sets num_ctx, keep_alive, temperature 0 and the schema as format", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply('{"rationale":"r","score":3}'));
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await provider.generate(request())).toEqual({ rationale: "r", score: 3 });
    expect(calls[0]?.url).toBe("http://ollama.example:11434/api/chat");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      model: "qwen3:32b",
      messages: [
        { role: "system", content: "You judge fit." },
        { role: "user", content: "Loman Supply Co sells to New England." },
      ],
      format: z.toJSONSchema(Verdict),
      stream: false,
      think: false,
      keep_alive: "30m",
      options: { temperature: 0, num_ctx: 16384 },
    });
  });

  test("chat request takes temperature and num_ctx from the request options", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply('{"rationale":"r","score":3}'));
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await provider.generate({ ...request(), options: { temperature: 0.2, numCtx: 8192 } });
    const body = JSON.parse(String(calls[0]?.init.body));
    expect(body.options).toEqual({ temperature: 0.2, num_ctx: 8192 });
  });

  test("keep_alive follows the provider options", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply('{"rationale":"r","score":3}'));
    const provider = ollamaProvider({
      baseUrl: "http://ollama.example:11434",
      fetch: doFetch,
      keepAlive: "1h",
    });
    await provider.generate(request());
    expect(JSON.parse(String(calls[0]?.init.body)).keep_alive).toBe("1h");
  });

  test("schema-invalid output throws LlmOutputError", async () => {
    const { doFetch } = fakeFetch(() => chatReply('{"rationale":"r","score":"high"}'));
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await expect(provider.generate(request())).rejects.toBeInstanceOf(LlmOutputError);
  });

  test("unparseable output throws LlmOutputError", async () => {
    const { doFetch } = fakeFetch(() => chatReply("not json"));
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await expect(provider.generate(request())).rejects.toBeInstanceOf(LlmOutputError);
  });

  test("404 fails with model_not_found", async () => {
    const { doFetch } = fakeFetch(() =>
      Response.json({ error: "model 'qwen3:32b' not found" }, { status: 404 }),
    );
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await expect(provider.generate(request())).rejects.toThrow("model_not_found: qwen3:32b");
  });

  test("abort signal reaches fetch", async () => {
    const { calls, doFetch } = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    const ctl = new AbortController();
    const pending = provider.generate(request(ctl.signal));
    ctl.abort(new Error("job aborted"));
    await expect(pending).rejects.toThrow("job aborted");
    expect(calls[0]?.init.signal?.aborted).toBe(true);
  });

  test("a request past the timeout is aborted", async () => {
    const { doFetch } = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const provider = ollamaProvider({
      baseUrl: "http://ollama.example:11434",
      fetch: doFetch,
      timeoutMs: 10,
    });
    await expect(provider.generate(request())).rejects.toThrow();
  });
});

describe("ollama generateJson", () => {
  const jsonRequest = (signal = new AbortController().signal) => ({
    model: "qwen3:32b",
    system: "You read documents.",
    prompt: "Loman Brothers, loman.example.",
    jsonSchema: { type: "object", properties: { founded: { type: "integer" } } },
    options: { temperature: 0, numCtx: 16384 },
    signal,
  });

  test("ollama generateJson passes the JSON schema as format", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply('{"founded":"in 1950"}'));
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await provider.generateJson(jsonRequest())).toEqual({ founded: "in 1950" });
    expect(calls[0]?.url).toBe("http://ollama.example:11434/api/chat");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      model: "qwen3:32b",
      messages: [
        { role: "system", content: "You read documents." },
        { role: "user", content: "Loman Brothers, loman.example." },
      ],
      format: { type: "object", properties: { founded: { type: "integer" } } },
      stream: false,
      think: false,
      keep_alive: "30m",
      options: { temperature: 0, num_ctx: 16384 },
    });
  });

  test("a non-JSON answer throws LlmOutputError", async () => {
    const { doFetch } = fakeFetch(() => chatReply("Founded in 1950."));
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await expect(provider.generateJson(jsonRequest())).rejects.toBeInstanceOf(LlmOutputError);
  });

  test("abort signal reaches fetch", async () => {
    const { calls, doFetch } = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    const ctl = new AbortController();
    const pending = provider.generateJson(jsonRequest(ctl.signal));
    ctl.abort(new Error("job aborted"));
    await expect(pending).rejects.toThrow("job aborted");
    expect(calls[0]?.init.signal?.aborted).toBe(true);
  });
});

describe("llm capabilities", () => {
  test("listed models become capabilities", async () => {
    const { calls, doFetch } = fakeFetch(() =>
      Response.json({ models: [{ name: "qwen3:32b" }, { name: "llama3" }] }),
    );
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await discoverLlm([provider], new AbortController().signal)).toEqual({
      capabilities: ["llm:ollama:qwen3:32b", "llm:ollama:llama3:latest"],
      problems: [],
    });
    expect(calls[0]?.url).toBe("http://ollama.example:11434/api/tags");
  });

  test("unreachable Ollama offers no llm capability", async () => {
    const { doFetch } = fakeFetch(() => Promise.reject(new TypeError("connection refused")));
    const provider = ollamaProvider({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await discoverLlm([provider], new AbortController().signal)).toEqual({
      capabilities: [],
      problems: [{ provider: "ollama", kind: "llm_unreachable" }],
    });
  });
});
