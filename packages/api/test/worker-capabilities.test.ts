import { describe, expect, test } from "bun:test";
import type { OfferedCapability } from "@willy/shared";
import { createWorkerToken } from "../src/workers/tokens";
import { declarationFor, IDENTIFY, testApp } from "./helpers";

const T = new Date("2026-06-01T12:00:00.000Z");
const later = (ms: number) => new Date(T.getTime() + ms);

type App = Awaited<ReturnType<typeof testApp>>["app"];

const identify = (app: App, token: string, body: unknown = IDENTIFY) =>
  app.request("/workers/session", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

async function capabilities(app: App): Promise<OfferedCapability[]> {
  const res = await app.request("/workers/capabilities");
  expect(res.status).toBe(200);
  return (await res.json()) as OfferedCapability[];
}

describe("GET /workers/capabilities", () => {
  test("lists the tools and models a live session offered, not its jobs, net or credentials", async () => {
    const clock = { now: T };
    const { app, anon, db } = await testApp({ now: () => clock.now });
    const { token } = await createWorkerToken(db, "loman");
    expect((await identify(app, token)).status).toBe(201);
    expect(await capabilities(app)).toEqual([
      {
        capability: "llm:ollama:qwen3:14b",
        kind: "connector",
        tool: null,
        live: true,
        lastOfferedAt: T.toISOString(),
      },
      {
        capability: "tool:httpx",
        kind: "tool",
        tool: declarationFor("tool:httpx"),
        live: true,
        lastOfferedAt: T.toISOString(),
      },
    ]);
    expect((await anon.request("/workers/capabilities")).status).toBe(401);
  });

  test("a later identify replaces a tool's declaration", async () => {
    const clock = { now: T };
    const { app, db } = await testApp({ now: () => clock.now });
    const { token } = await createWorkerToken(db, "loman");
    expect((await identify(app, token)).status).toBe(201);
    clock.now = later(5_000);
    const changed = { ...declarationFor("tool:httpx"), version: "2.0.0", description: "Fetches." };
    expect((await identify(app, token, { ...IDENTIFY, tools: [changed] })).status).toBe(201);
    const listed = await capabilities(app);
    expect(listed.find((c) => c.capability === "tool:httpx")).toEqual({
      capability: "tool:httpx",
      kind: "tool",
      tool: changed,
      live: true,
      lastOfferedAt: later(5_000).toISOString(),
    });
  });

  test("an offer stays listed, not live, once its session ends", async () => {
    const clock = { now: T };
    const { app, db } = await testApp({ now: () => clock.now });
    const { token } = await createWorkerToken(db, "loman");
    const res = await identify(app, token);
    const { sessionId } = (await res.json()) as { sessionId: string };
    const closed = await app.request(`/workers/session/${sessionId}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(closed.status).toBe(204);
    expect((await capabilities(app)).map(({ capability, live }) => ({ capability, live }))).toEqual(
      [
        { capability: "llm:ollama:qwen3:14b", live: false },
        { capability: "tool:httpx", live: false },
      ],
    );
  });
});
