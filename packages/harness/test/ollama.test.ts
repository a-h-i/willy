import { describe, expect, test } from "bun:test";
import { discoverLlm } from "../src/connectors/discover";
import { ollamaConnector } from "../src/connectors/ollama";
import { LlmOutputError } from "../src/connectors/provider";
import { createCooldowns } from "../src/cooldowns";
import { silentLogger } from "../src/log";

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

/** A reply that never comes; the request rejects when its signal aborts, as fetch does. */
const hang = (init: RequestInit) =>
  new Promise<Response>((_resolve, reject) =>
    init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
  );

const chatReply = (content: string) => Response.json({ message: { role: "assistant", content } });

const ollama = (opts: Parameters<typeof ollamaConnector>[0]) =>
  ollamaConnector(opts)({ cooldowns: createCooldowns(), log: silentLogger });

const jsonRequest = (signal = new AbortController().signal) => ({
  model: "qwen3:32b",
  system: "You read documents.",
  prompt: "Loman Brothers, loman.example.",
  jsonSchema: { type: "object", properties: { founded: { type: "integer" } } },
  signal,
});

describe("ollama connector", () => {
  test("an answer that takes longer than Bun's idle timeout still arrives", async () => {
    const run = Bun.spawn(["bun", `${import.meta.dir}/fixtures/slow-ollama.ts`, "9000"], {
      env: { ...process.env, BUN_CONFIG_HTTP_IDLE_TIMEOUT: "2" },
      stdout: "pipe",
    });
    const out = JSON.parse((await new Response(run.stdout).text()).trim());
    expect(out).toEqual({ answer: { founded: 1850 } });
  }, 30_000);

  test("generateJson posts one chat request with the schema as format, num_ctx 32768, keep_alive and temperature 0", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply('{"founded":"in 1950"}'));
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await provider.generateJson(jsonRequest())).toEqual({ founded: "in 1950" });
    expect(calls[0]?.url).toBe("http://ollama.example:11434/api/chat");
    expect(calls[0]?.init.method).toBe("POST");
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
      options: { temperature: 0, num_ctx: 32768 },
    });
  });

  test("the request's temperature is sent", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply("{}"));
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await provider.generateJson({ ...jsonRequest(), temperature: 0.2 });
    expect(JSON.parse(String(calls[0]?.init.body)).options.temperature).toBe(0.2);
  });

  test("keep_alive follows the connector config", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply("{}"));
    const provider = ollama({
      baseUrl: "http://ollama.example:11434",
      fetch: doFetch,
      keepAlive: "1h",
    });
    await provider.generateJson(jsonRequest());
    expect(JSON.parse(String(calls[0]?.init.body)).keep_alive).toBe("1h");
  });

  test("404 fails with model_not_found", async () => {
    const { doFetch } = fakeFetch(() =>
      Response.json({ error: "model 'qwen3:32b' not found" }, { status: 404 }),
    );
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await expect(provider.generateJson(jsonRequest())).rejects.toThrow(
      "model_not_found: qwen3:32b",
    );
  });

  test("a request past the timeout is aborted", async () => {
    const { doFetch } = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const provider = ollama({
      baseUrl: "http://ollama.example:11434",
      fetch: doFetch,
      timeoutMs: 10,
    });
    await expect(provider.generateJson(jsonRequest())).rejects.toThrow();
  });

  test("a non-JSON answer throws LlmOutputError", async () => {
    const { doFetch } = fakeFetch(() => chatReply("Founded in 1950."));
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await expect(provider.generateJson(jsonRequest())).rejects.toBeInstanceOf(LlmOutputError);
  });

  test("abort signal reaches fetch", async () => {
    const { calls, doFetch } = fakeFetch(
      ({ init }) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    const ctl = new AbortController();
    const pending = provider.generateJson(jsonRequest(ctl.signal));
    ctl.abort(new Error("job aborted"));
    await expect(pending).rejects.toThrow("job aborted");
    expect(calls[0]?.init.signal?.aborted).toBe(true);
  });

  test("requests refuse redirects", async () => {
    const { calls, doFetch } = fakeFetch(() => chatReply("{}"));
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    await provider.generateJson(jsonRequest());
    expect(calls[0]?.init.redirect).toBe("error");
  });
});

describe("llm capabilities", () => {
  const tagsAndShow = (
    names: string[],
    show: (model: string, init: RequestInit) => Response | Promise<Response>,
  ) =>
    fakeFetch(({ url, init }) =>
      url.endsWith("/api/tags")
        ? Response.json({ models: names.map((name) => ({ name })) })
        : show(JSON.parse(String(init.body)).model, init),
    );

  test("listed models that complete become capabilities", async () => {
    const { calls, doFetch } = tagsAndShow(["qwen3:32b", "llama3"], () =>
      Response.json({ capabilities: ["completion", "tools"] }),
    );
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await discoverLlm([provider], new AbortController().signal)).toMatchObject({
      capabilities: ["llm:ollama:qwen3:32b", "llm:ollama:llama3:latest"],
      problems: [],
    });
    expect(calls[0]?.url).toBe("http://ollama.example:11434/api/tags");
    expect(calls[1]?.url).toBe("http://ollama.example:11434/api/show");
    expect(calls[1]?.init.method).toBe("POST");
  });

  test("an embedding model is not offered and a chat model is", async () => {
    const { doFetch } = tagsAndShow(["nomic-embed-text", "qwen3:32b"], (model) =>
      Response.json({
        capabilities: model === "nomic-embed-text" ? ["embedding"] : ["completion", "tools"],
      }),
    );
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await provider.listModels(new AbortController().signal)).toEqual(["qwen3:32b"]);
  });

  test("a model whose show answer has no capabilities is offered", async () => {
    const { doFetch } = tagsAndShow(["old-model"], () => Response.json({ details: {} }));
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await provider.listModels(new AbortController().signal)).toEqual(["old-model"]);
  });

  test("a failing show call keeps that model and drops no other", async () => {
    const { doFetch } = tagsAndShow(["broken", "nomic-embed-text", "qwen3:32b"], (model) =>
      model === "broken"
        ? Response.json({ error: "boom" }, { status: 500 })
        : Response.json({
            capabilities: model === "nomic-embed-text" ? ["embedding"] : ["completion"],
          }),
    );
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await provider.listModels(new AbortController().signal)).toEqual([
      "broken",
      "qwen3:32b",
    ]);
  });

  test("a show that does not answer in time keeps that model and the others are still listed", async () => {
    const { doFetch } = tagsAndShow(["slow", "nomic-embed-text", "qwen3:32b"], (model, init) =>
      model === "slow"
        ? hang(init)
        : Response.json({
            capabilities: model === "nomic-embed-text" ? ["embedding"] : ["completion"],
          }),
    );
    const provider = ollama({
      baseUrl: "http://ollama.example:11434",
      fetch: doFetch,
      showTimeoutMs: 20,
    });
    const signal = AbortSignal.timeout(500);
    expect(await discoverLlm([provider], signal)).toMatchObject({
      capabilities: ["llm:ollama:slow:latest", "llm:ollama:qwen3:32b"],
      problems: [],
    });
  });

  test("a stop while shows are pending stops the listing", async () => {
    const { doFetch } = tagsAndShow(["slow"], (_model, init) => hang(init));
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    const ctl = new AbortController();
    const pending = provider.listModels(ctl.signal);
    await Bun.sleep(10);
    ctl.abort(new Error("stopping"));
    await expect(pending).rejects.toThrow("stopping");
  });

  test("unreachable Ollama offers no llm capability", async () => {
    const { doFetch } = fakeFetch(() => Promise.reject(new TypeError("connection refused")));
    const provider = ollama({ baseUrl: "http://ollama.example:11434", fetch: doFetch });
    expect(await discoverLlm([provider], new AbortController().signal)).toMatchObject({
      capabilities: [],
      problems: [{ provider: "ollama", kind: "llm_unreachable" }],
    });
  });
});
