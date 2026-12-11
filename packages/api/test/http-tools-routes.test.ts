import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { OfferedCapability } from "@willy/shared";
import type { HttpTool, SavedHttpTool, ToolDeclaration } from "@willy/shared/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { captureRefresh, IDENTIFY, testApp } from "./helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

let setup: Setup;
let refresh: ReturnType<typeof captureRefresh>;

const lookup: HttpTool = {
  name: "http.lookup",
  description: "Looks a company up",
  inputSchema: { type: "object", properties: { domain: { type: "string" } } },
  sideEffect: false,
  method: "GET",
  url: "https://api.example.com/companies/{{input.domain}}",
  headers: { Authorization: "Bearer {{secret.LOOKUP_KEY}}" },
  body: null,
  findingMap: [{ kind: "company.size", value: "/response/body/size", url: "/request/url" }],
};

const send = (method: string, path: string, body?: unknown) =>
  setup.app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const create = async (tool: HttpTool = lookup): Promise<SavedHttpTool> => {
  const res = await send("POST", "/http-tools", tool);
  expect(res.status).toBe(201);
  return (await res.json()) as SavedHttpTool;
};

const pathsOf = async (res: Response) =>
  ((await res.json()) as { issues: { path: (string | number)[] }[] }).issues.map((i) =>
    i.path.join("."),
  );

beforeEach(async () => {
  setup = await testApp();
  refresh = captureRefresh();
});

afterEach(() => refresh.restore());

describe("HTTP tool routes", () => {
  test("creates, lists, edits and deletes a tool, touching settings on each write", async () => {
    const saved = await create();
    expect(saved).toMatchObject(lookup);
    const edited = { ...lookup, description: "Looks it up again" };
    const put = await send("PUT", `/http-tools/${saved.id}`, edited);
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ ...edited, id: saved.id });
    const listed = (await (await send("GET", "/http-tools")).json()) as SavedHttpTool[];
    expect(listed).toEqual([expect.objectContaining({ ...edited, id: saved.id })]);
    expect((await send("DELETE", `/http-tools/${saved.id}`)).status).toBe(204);
    expect(await (await send("GET", "/http-tools")).json()).toEqual([]);
    expect(refresh.messages.map((m) => m.subject)).toEqual([
      "refresh.settings",
      "refresh.settings",
      "refresh.settings",
    ]);
  });

  test("refuses a tool that breaks a rule, with the issue under its field", async () => {
    const secretInUrl = { ...lookup, url: "https://api.example.com/?k={{secret.LOOKUP_KEY}}" };
    const res = await send("POST", "/http-tools", secretInUrl);
    expect(res.status).toBe(400);
    expect(await pathsOf(res)).toEqual(["url"]);
    const saved = await create();
    const put = await send("PUT", `/http-tools/${saved.id}`, { ...lookup, name: "lookup" });
    expect(put.status).toBe(400);
    expect(await pathsOf(put)).toEqual(["name"]);
  });

  test("refuses a duplicate name with 409 and an issue at name", async () => {
    await create();
    const dup = await send("POST", "/http-tools", lookup);
    expect(dup.status).toBe(409);
    expect(await dup.clone().json()).toMatchObject({ error: "name_taken" });
    expect(await pathsOf(dup)).toEqual(["name"]);
    const other = await create({ ...lookup, name: "http.other" });
    const renamed = await send("PUT", `/http-tools/${other.id}`, lookup);
    expect(renamed.status).toBe(409);
  });

  test("answers 404 for an unknown tool", async () => {
    const id = crypto.randomUUID();
    expect((await send("PUT", `/http-tools/${id}`, lookup)).status).toBe(404);
    expect((await send("DELETE", `/http-tools/${id}`)).status).toBe(404);
  });

  test("needs a signed-in user", async () => {
    expect((await setup.anon.request("/http-tools")).status).toBe(401);
  });
});

describe("GET /workers/http-tools", () => {
  test("lists the tools for a worker token and refuses anything else", async () => {
    const saved = await create();
    const { token } = await createWorkerToken(setup.db, "loman");
    const res = await setup.anon.request("/workers/http-tools", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ tools: [saved] });
    expect((await setup.anon.request("/workers/http-tools")).status).toBe(401);
    expect((await setup.app.request("/workers/http-tools")).status).toBe(401);
  });
});

describe("GET /workers/capabilities with HTTP tools", () => {
  test("a deleted HTTP tool is no longer listed; other tools stay", async () => {
    const saved = await create();
    const declaration: ToolDeclaration = {
      name: lookup.name,
      version: "abc",
      description: lookup.description,
      inputSchema: lookup.inputSchema,
      sideEffect: false,
      lane: "metered_api",
    };
    const { token } = await createWorkerToken(setup.db, "loman");
    const identify = {
      ...IDENTIFY,
      capabilities: [...IDENTIFY.capabilities, "tool:http.lookup"],
      lanes: IDENTIFY.lanes.map((l) =>
        l.lane === "metered_api"
          ? { ...l, capabilities: [...l.capabilities, "tool:http.lookup"] }
          : l,
      ),
      tools: [...IDENTIFY.tools, declaration],
    };
    const opened = await setup.anon.request("/workers/session", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(identify),
    });
    expect(opened.status).toBe(201);
    const listed = async () =>
      ((await (await send("GET", "/workers/capabilities")).json()) as OfferedCapability[]).map(
        (c) => c.capability,
      );
    expect(await listed()).toEqual(["llm:ollama:qwen3:14b", "tool:http.lookup", "tool:httpx"]);
    expect((await send("DELETE", `/http-tools/${saved.id}`)).status).toBe(204);
    expect(await listed()).toEqual(["llm:ollama:qwen3:14b", "tool:httpx"]);
  });
});
