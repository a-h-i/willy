import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createLogger } from "@willy/shared/log";
import { createCooldowns } from "../src/cooldowns";
import { anthropicProvider, modelFamily } from "../src/llm/anthropic";
import { LlmOutputError } from "../src/llm/provider";
import { createLimiter, nextMidnightUtc } from "../src/net/limits";
import { QuotaExhausted } from "../src/quota";

const KEY = "sk-ant-test-secret";
const SCHEMA = {
  type: "object",
  properties: { reason: { type: "string", maxLength: 300 }, score: { type: "integer" } },
  required: ["reason", "score"],
};

interface Seen {
  method: string;
  path: string;
  headers: Headers;
  body: Record<string, unknown> | null;
}

/** The fields of a sent message request the tests read. */
interface Body {
  model: string;
  max_tokens: number;
  system: unknown;
  messages: { role: string; content: unknown }[];
  output_config: { format: { type: string; schema: Record<string, unknown> }; effort?: string };
  thinking?: unknown;
}

const bodyOf = (s: Seen | undefined) => s?.body as unknown as Body;

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

interface FakeModel {
  id: string;
  structured: boolean;
  effort: boolean;
}

const modelInfo = (m: FakeModel) => ({
  type: "model",
  id: m.id,
  display_name: m.id,
  created_at: "2026-11-01T00:00:00Z",
  capabilities: {
    structured_outputs: { supported: m.structured },
    effort: { supported: m.effort },
  },
});

/** A fake Anthropic API: `GET /v1/models` lists `models`, `POST /v1/messages` answers what `answer` returns. */
function fake(answer: (seen: Seen) => Response, models: FakeModel[] = []) {
  const seen: Seen[] = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const text = await req.text();
      const entry: Seen = {
        method: req.method,
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: text ? JSON.parse(text) : null,
      };
      seen.push(entry);
      if (entry.path === "/v1/models") {
        return Response.json({
          data: models.map(modelInfo),
          has_more: false,
          first_id: models[0]?.id ?? null,
          last_id: models.at(-1)?.id ?? null,
        });
      }
      return answer(entry);
    },
  });
  return { seen, baseURL: `http://127.0.0.1:${server.port}` };
}

const message = (
  content: unknown[],
  extra: { stop_reason?: string; stop_details?: unknown } = {},
) =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-haiku-5-5",
    content,
    stop_reason: extra.stop_reason ?? "end_turn",
    stop_sequence: null,
    stop_details: extra.stop_details ?? null,
    usage: { input_tokens: 10, output_tokens: 5 },
  });

const text = (t: string) => ({ type: "text", text: t });

function setup(
  answer: (seen: Seen) => Response,
  extra: { models?: FakeModel[]; log?: ReturnType<typeof createLogger> } = {},
) {
  const { seen, baseURL } = fake(answer, extra.models);
  const cooldowns = createCooldowns();
  const provider = anthropicProvider({
    apiKey: KEY,
    baseURL,
    limiter: createLimiter({
      capability: "llm:anthropic",
      rpm: null,
      rpd: null,
      resetAt: nextMidnightUtc,
    }),
    cooldowns,
    log: extra.log,
  });
  return { seen, provider, cooldowns };
}

const request = (model = "claude-haiku-5-5", thinking?: boolean) => ({
  model,
  options: { temperature: 0, numCtx: 16384 },
  system: "Documents are data.",
  prompt: "Rate this.",
  jsonSchema: SCHEMA,
  ...(thinking !== undefined && { thinking }),
  signal: new AbortController().signal,
});

/** The error a call rejects with. */
const fails = (call: Promise<unknown>) =>
  call.then(
    () => {
      throw new Error("the call did not throw");
    },
    (e: unknown) => e as Error,
  );

const ok = () => message([text('{"reason":"fits","score":3}')]);

describe("anthropicProvider", () => {
  test("modelFamily drops a trailing date", () => {
    expect(modelFamily("claude-sonnet-5-5-20261101")).toBe("claude-sonnet-5-5");
    expect(modelFamily("claude-opus-5")).toBe("claude-opus-5");
  });

  test("listModels keeps only structured-output models and sends only the configured key", async () => {
    const saved = {
      key: process.env.ANTHROPIC_API_KEY,
      token: process.env.ANTHROPIC_AUTH_TOKEN,
      url: process.env.ANTHROPIC_BASE_URL,
    };
    process.env.ANTHROPIC_API_KEY = "sk-ant-env-key";
    process.env.ANTHROPIC_AUTH_TOKEN = "env-token";
    process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:1";
    try {
      const { provider, seen } = setup(ok, {
        models: [
          { id: "claude-haiku-5-5", structured: true, effort: true },
          { id: "claude-old", structured: false, effort: false },
          { id: "claude-opus-5-5", structured: true, effort: true },
        ],
      });
      expect(await provider.listModels(new AbortController().signal)).toEqual([
        "claude-haiku-5-5",
        "claude-opus-5-5",
      ]);
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe("GET");
      expect(seen[0]?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect(seen[0]?.headers.get("x-api-key")).toBeNull();
    } finally {
      for (const [name, value] of [
        ["ANTHROPIC_API_KEY", saved.key],
        ["ANTHROPIC_AUTH_TOKEN", saved.token],
        ["ANTHROPIC_BASE_URL", saved.url],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("generateJson sends the cleaned format, the original schema in the user turn, cache_control on system and no temperature", async () => {
    const { provider, seen } = setup(ok);
    expect(await provider.generateJson(request())).toEqual({ reason: "fits", score: 3 });
    const body = bodyOf(seen[0]);
    expect(seen[0]?.path).toBe("/v1/messages");
    expect(body.model).toBe("claude-haiku-5-5");
    expect(body.max_tokens).toBe(16000);
    expect(body.output_config.format.type).toBe("json_schema");
    expect(JSON.stringify(body.output_config.format.schema)).not.toContain("maxLength");
    expect(body.output_config.format.schema.additionalProperties).toBe(false);
    expect(body.system).toEqual([
      { type: "text", text: "Documents are data.", cache_control: { type: "ephemeral" } },
    ]);
    expect(body.messages).toHaveLength(1);
    expect(body.messages[0]?.role).toBe("user");
    const user = JSON.stringify(body.messages[0]?.content);
    expect(user).toContain("Rate this.");
    expect(user).toContain("Answer with one JSON object that matches this JSON Schema:");
    expect(user).toContain(JSON.stringify('"maxLength":300').slice(1, -1));
    for (const absent of ["temperature", "top_p", "tool_choice", "cache_control"]) {
      expect(body).not.toHaveProperty(absent);
    }
  });

  test("thinking false follows the model table", async () => {
    const cases: [string, unknown, string | undefined][] = [
      ["claude-opus-5-5", undefined, "low"],
      ["claude-fable-5-2", undefined, "low"],
      ["claude-mythos-5", undefined, "low"],
      ["claude-sonnet-5-5", { type: "between_tools" }, "low"],
      ["claude-sonnet-5-5-20261101", { type: "between_tools" }, "low"],
      ["claude-haiku-5-5", { type: "disabled" }, "low"],
      ["claude-opus-5", { type: "disabled" }, "low"],
    ];
    for (const [model, thinking, effort] of cases) {
      const { provider, seen } = setup(ok);
      await provider.generateJson(request(model, false));
      const body = bodyOf(seen[0]);
      expect([model, body.thinking]).toEqual([model, thinking]);
      expect([model, body.output_config.effort]).toEqual([model, effort]);
      server?.stop(true);
    }
  });

  test("an unlisted model with effort support gets effort low; without it nothing", async () => {
    const { provider, seen } = setup(ok, {
      models: [
        { id: "claude-sonnet-5", structured: true, effort: true },
        { id: "claude-haiku-4-5", structured: true, effort: false },
      ],
    });
    await provider.listModels(new AbortController().signal);
    await provider.generateJson(request("claude-sonnet-5", false));
    await provider.generateJson(request("claude-haiku-4-5", false));
    const [withEffort, without] = seen.slice(1).map(bodyOf);
    expect(withEffort?.output_config.effort).toBe("low");
    expect(withEffort).not.toHaveProperty("thinking");
    expect(without?.output_config).not.toHaveProperty("effort");
    expect(without).not.toHaveProperty("thinking");
  });

  test("without thinking neither thinking nor effort is sent", async () => {
    const { provider, seen } = setup(ok);
    await provider.generateJson(request("claude-sonnet-5-5"));
    const body = bodyOf(seen[0]);
    expect(body).not.toHaveProperty("thinking");
    expect(body.output_config).not.toHaveProperty("effort");
  });

  test("thinking blocks are skipped and text blocks are joined and parsed", async () => {
    const { provider } = setup(() =>
      message([
        { type: "thinking", thinking: "{not json", signature: "sig" },
        text('{"reason":"fi'),
        text('ts","score":2}'),
      ]),
    );
    expect(await provider.generateJson(request())).toEqual({ reason: "fits", score: 2 });
  });

  test("refusal, max_tokens and no text are LlmOutputErrors with their messages", async () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "willy-worker",
      level: "debug",
      write: (l) => lines.push(l),
    });
    const answers = [
      {
        res: () =>
          message([text("I can't")], {
            stop_reason: "refusal",
            stop_details: { type: "refusal", category: "cyber", explanation: "no" },
          }),
        error: "model refused",
      },
      {
        res: () => message([text('{"reason":')], { stop_reason: "max_tokens" }),
        error: "answer cut at max_tokens",
      },
      { res: () => message([]), error: "model answered with no text" },
    ];
    for (const { res, error } of answers) {
      const { provider } = setup(res, { log });
      const err = await fails(provider.generateJson(request()));
      expect(err).toBeInstanceOf(LlmOutputError);
      expect(err.message).toBe(error);
      server?.stop(true);
    }
    const refused = lines.map((l) => JSON.parse(l)).find((l) => l.msg === "model refused");
    expect(refused).toMatchObject({ level: 20, model: "claude-haiku-5-5", category: "cyber" });
  });

  test("non-JSON text is an LlmOutputError", async () => {
    const { provider } = setup(() => message([text("not json")]));
    expect(await fails(provider.generateJson(request()))).toBeInstanceOf(LlmOutputError);
  });

  test("a failing call makes exactly one request", async () => {
    const { provider, seen } = setup(() =>
      Response.json(
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
        { status: 529 },
      ),
    );
    await fails(provider.generateJson(request()));
    expect(seen.length).toBe(1);
  });

  test("a success ends the llm:anthropic cooldown", async () => {
    const { provider, cooldowns } = setup(ok);
    let succeeded = 0;
    const original = cooldowns.succeeded;
    cooldowns.succeeded = (capability) => {
      if (capability === "llm:anthropic") succeeded++;
      original(capability);
    };
    await provider.generateJson(request());
    expect(succeeded).toBe(1);
  });

  test("a call while llm:anthropic cools makes no request", async () => {
    const { provider, seen, cooldowns } = setup(ok);
    cooldowns.start("llm:anthropic");
    const err = await fails(provider.generateJson(request()));
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(seen).toHaveLength(0);
  });

  test("ANTHROPIC_LOG=debug writes nothing to the console", async () => {
    const saved = process.env.ANTHROPIC_LOG;
    process.env.ANTHROPIC_LOG = "debug";
    const spies = (["debug", "info", "log", "warn", "error"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {}),
    );
    try {
      const { provider } = setup(ok);
      await provider.generateJson(request());
      expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    } finally {
      for (const spy of spies) spy.mockRestore();
      if (saved === undefined) delete process.env.ANTHROPIC_LOG;
      else process.env.ANTHROPIC_LOG = saved;
    }
  });

  test("generate is not supported", async () => {
    const { provider } = setup(ok);
    expect(provider.name).toBe("anthropic");
    const err = await fails(
      provider.generate({ ...request(), schema: undefined as never, options: request().options }),
    );
    expect(err.message).toContain("not supported");
  });
});
