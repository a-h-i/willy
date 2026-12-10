import { describe, expect, test } from "bun:test";
import { WorkerReportSchema } from "@willy/shared/engine";
import { createLogger } from "@willy/shared/log";
import { ApiClient } from "../src/client";
import { discoverLlm } from "../src/llm/capabilities";
import type { LlmProvider } from "../src/llm/provider";
import { cooldownReport, sendReports, startupReports } from "../src/report";

const SESSION = "5b1d0e3a-7c4f-4e2a-9d81-3f6a2b9c0e17";

const provider = (name: string, models: () => Promise<string[]>): LlmProvider => ({
  name,
  listModels: models,
  generate: () => Promise.reject(new Error("unused")),
  generateJson: () => Promise.reject(new Error("unused")),
});

describe("startupReports", () => {
  test("a missing tool becomes one tool_missing warning naming the tool", () => {
    expect(startupReports({ missing: ["httpx", "dnsx"] }, { problems: [] })).toEqual([
      {
        level: "warning",
        kind: "tool_missing",
        message: "httpx not found on PATH or not the expected tool",
      },
      {
        level: "warning",
        kind: "tool_missing",
        message: "dnsx not found on PATH or not the expected tool",
      },
    ]);
  });

  test("an unreachable provider is llm_unreachable; a reachable one without models is no_llm_models", async () => {
    const llm = await discoverLlm(
      [
        provider("ollama", () => Promise.reject(new Error("connection refused"))),
        provider("vllm", async () => []),
        provider("odd", async () => ["has space"]),
        provider("fine", async () => ["m"]),
      ],
      new AbortController().signal,
    );
    expect(startupReports({ missing: [] }, llm)).toEqual([
      { level: "warning", kind: "llm_unreachable", message: "ollama unreachable" },
      { level: "warning", kind: "no_llm_models", message: "vllm lists no models" },
      { level: "warning", kind: "no_llm_models", message: "odd lists no models" },
    ]);
  });

  test("every report is within the shared schema's bounds", () => {
    const long = "x".repeat(900);
    const reports = startupReports({ missing: [long] }, { problems: [] });
    expect(reports.every((r) => WorkerReportSchema.safeParse(r).success)).toBe(true);
  });
});

describe("sendReports", () => {
  test("a failing report call is logged and the rest are still sent", async () => {
    const lines: string[] = [];
    const log = createLogger({
      service: "willy-worker",
      level: "debug",
      write: (l) => lines.push(l),
    });
    const sent: string[] = [];
    const send = async (r: { message: string }) => {
      if (r.message === "b") throw new Error("api down");
      sent.push(r.message);
    };
    const mk = (message: string) => ({ level: "warning", kind: "tool_missing", message }) as const;
    await sendReports(send, [mk("a"), mk("b"), mk("c")], log);
    expect(sent).toEqual(["a", "c"]);
    const warns = lines.map((l) => JSON.parse(l)).filter((r) => r.level === 40);
    expect(warns).toHaveLength(1);
  });

  test("a report the API never answers is abandoned after the timeout, and the next is still sent", async () => {
    const log = createLogger({ service: "willy-worker", level: "debug", write: () => {} });
    const seen: string[] = [];
    const doFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as Request, init);
      const { message } = (await req.json()) as { message: string };
      seen.push(message);
      if (message === "hang") {
        return new Promise<Response>((_res, reject) =>
          req.signal.addEventListener("abort", () => reject(req.signal.reason)),
        );
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const client = new ApiClient("http://willy.example", "wly_t", doFetch);
    const mk = (message: string) => ({ level: "warning", kind: "tool_missing", message }) as const;
    await sendReports(
      (r, signal) => client.report(SESSION, r, signal),
      [mk("hang"), mk("next")],
      log,
      {
        timeoutMs: 20,
      },
    );
    expect(seen).toEqual(["hang", "next"]);
  });

  test("a shutdown signal abandons a pending report", async () => {
    const log = createLogger({ service: "willy-worker", level: "debug", write: () => {} });
    const ctl = new AbortController();
    const doFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as Request, init);
      return new Promise<Response>((_res, reject) =>
        req.signal.addEventListener("abort", () => reject(req.signal.reason)),
      );
    }) as typeof fetch;
    const client = new ApiClient("http://willy.example", "wly_t", doFetch);
    const sending = sendReports(
      (r, signal) => client.report(SESSION, r, signal),
      [{ level: "warning", kind: "tool_missing", message: "x" }],
      log,
      { signal: ctl.signal, timeoutMs: 60_000 },
    );
    ctl.abort();
    await sending;
  });

  test("ApiClient.report posts to the session's report route", async () => {
    const calls: { url: string; body: unknown; auth: string | null }[] = [];
    const doFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const req = new Request(input as Request, init);
      calls.push({
        url: req.url,
        body: await req.json(),
        auth: req.headers.get("authorization"),
      });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const client = new ApiClient("http://willy.example", "wly_t", doFetch);
    await client.report(SESSION, {
      level: "warning",
      kind: "tool_missing",
      message: "httpx not found on PATH or not the expected tool",
    });
    expect(calls).toEqual([
      {
        url: `http://willy.example/workers/session/${SESSION}/report`,
        body: {
          level: "warning",
          kind: "tool_missing",
          message: "httpx not found on PATH or not the expected tool",
        },
        auth: "Bearer wly_t",
      },
    ]);
  });
});

describe("cooldownReport", () => {
  test('a quota report reads "search:tavily quota exhausted; cooling until 14:32 UTC"', () => {
    const until = new Date("2026-12-02T14:32:41Z");
    expect(cooldownReport({ capability: "search:tavily", until, rejectedKey: false })).toEqual({
      level: "warning",
      kind: "quota_exhausted",
      capability: "search:tavily",
      message: "search:tavily quota exhausted; cooling until 14:32 UTC",
    });
  });

  test("a quota report names the provider's reason", () => {
    const until = new Date("2026-12-02T14:32:41Z");
    expect(
      cooldownReport({
        capability: "search:deepseek",
        until,
        rejectedKey: false,
        reason: "Insufficient Balance",
      }).message,
    ).toBe("search:deepseek quota exhausted: Insufficient Balance; cooling until 14:32 UTC");
  });

  test("an unavailable capability reads its retry time and reason", () => {
    const until = new Date("2026-12-02T14:32:41Z");
    expect(
      cooldownReport({
        capability: "embed:m",
        until,
        rejectedKey: false,
        unavailable: "downloading x answered 503",
      }),
    ).toEqual({
      level: "warning",
      kind: "capability_unavailable",
      capability: "embed:m",
      message: "embed:m unavailable; retrying at 14:32 UTC: downloading x answered 503",
    });
  });

  test('a rejected key reads "llm:gemini key rejected"', () => {
    const until = new Date("2026-12-02T14:32:41Z");
    expect(cooldownReport({ capability: "llm:gemini", until, rejectedKey: true })).toEqual({
      level: "warning",
      kind: "quota_exhausted",
      capability: "llm:gemini",
      message: "llm:gemini key rejected",
    });
  });
});
