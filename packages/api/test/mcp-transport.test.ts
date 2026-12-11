import { beforeEach, describe, expect, test } from "bun:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq, sql } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, leads, users } from "../src/db/schema";
import { createMcpToken, revokeMcpToken } from "../src/users/mcp-tokens";
import { captureLogs, testApp } from "./helpers";
import { callTool, LEGACY_REVISION, mcpRpc, seedService } from "./mcp-helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;

/** Design §7.3's table order of willy's tools. */
const TABLE_ORDER = [
  "get_ready_leads",
  "get_lead_brief",
  "get_lead_context",
  "get_full",
  "get_drafts",
  "get_offer",
  "get_service_details",
  "save_drafts",
  "set_who_we_are",
  "save_services",
  "set_service_states",
  "save_customer_profiles",
  "save_contacts",
  "list_approvals",
  "decide_approval",
];

const MODERN_REVISION = "2026-07-28";

let setup: Setup;
let db: Db;
let token: string;
let tokenId: string;
let clock: Date;

beforeEach(async () => {
  clock = new Date("2026-12-03T10:00:00.000Z");
  setup = await testApp({ now: () => clock });
  db = setup.db;
  const created = await createMcpToken(db, setup.user.id, "Claude Code", clock);
  if (created === "name_taken") throw new Error("token name taken");
  token = created.token;
  tokenId = created.id;
});

type Tool = {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, unknown>;
};

async function listTools(): Promise<Tool[]> {
  const { status, message } = await mcpRpc(setup.anon, token, "tools/list");
  expect(status).toBe(200);
  return ((message?.result ?? {}) as { tools: Tool[] }).tools;
}

/** A v2 client pinned to the modern revision, its requests routed into the app. */
async function modernClient(bearer: string) {
  const client = new Client(
    { name: "willy-test", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: MODERN_REVISION } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
    fetch: (url, init) => Promise.resolve(setup.anon.request(new Request(url.toString(), init))),
    requestInit: { headers: { authorization: `Bearer ${bearer}` } },
  });
  await client.connect(transport);
  return client;
}

/** A modern tools/call as the v2 client sends it, with `mcpName` in the Mcp-Name header. */
const modernCall = (name: string, mcpName: string) =>
  setup.anon.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": MODERN_REVISION,
      "mcp-method": "tools/call",
      "mcp-name": mcpName,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_REVISION,
          "io.modelcontextprotocol/clientInfo": { name: "raw", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

describe("the /mcp endpoint", () => {
  test("the v2 client connects with a token, lists the registered tools in table order and reads the instructions from server/discover", async () => {
    const client = await modernClient(token);

    expect(client.getNegotiatedProtocolVersion()).toBe(MODERN_REVISION);
    expect(client.getInstructions()).toContain("get_offer once per session");
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("get_offer");
    expect(names).toContain("get_service_details");
    expect(names).toEqual(TABLE_ORDER.filter((n) => names.includes(n)));
    expect(names.every((n) => TABLE_ORDER.includes(n))).toBe(true);
    const result = await client.callTool({ name: "get_offer", arguments: {} });
    expect(result.isError).toBe(false);
    await client.close();
  });

  test("a legacy client initializes, lists and calls a tool, gets the instructions and no Mcp-Session-Id", async () => {
    const init = await mcpRpc(setup.anon, token, "initialize", {
      protocolVersion: LEGACY_REVISION,
      capabilities: {},
      clientInfo: { name: "legacy", version: "1.0.0" },
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    const result = (init.message?.result ?? {}) as {
      protocolVersion: string;
      instructions: string;
    };
    expect(result.protocolVersion).toBe(LEGACY_REVISION);
    expect(result.instructions).toContain("get_offer once per session");
    expect(result.instructions).toContain("Fits and the research brief come from get_full");
    expect(result.instructions).not.toContain("being rebuilt");

    const listed = await mcpRpc(setup.anon, token, "tools/list");
    expect(listed.headers.get("mcp-session-id")).toBeNull();
    const names = ((listed.message?.result ?? {}) as { tools: Tool[] }).tools.map((t) => t.name);
    expect(names).toContain("get_offer");

    const offer = await callTool(setup.anon, token, "get_offer", {});
    expect(offer.isError).toBe(false);
    expect(offer.body).toHaveProperty("services");
  });

  test("a modern request with a mismatched Mcp-Name is 400", async () => {
    expect((await modernCall("get_offer", "get_offer")).status).toBe(200);
    expect((await modernCall("get_offer", "get_service_details")).status).toBe(400);
  });

  test("no token, a revoked token or only a session cookie is 401 with the hint", async () => {
    const hint = {
      error: "unauthorized",
      message: "create a token in Settings › Account › MCP tokens",
    };
    const none = await setup.anon.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(none.status).toBe(401);
    expect(await none.json()).toEqual(hint);

    const unknown = await mcpRpc(setup.anon, "willy_mcp_not-a-token", "tools/list");
    expect(unknown.status).toBe(401);

    expect(await revokeMcpToken(db, setup.user.id, tokenId, clock)).toBe("revoked");
    const revoked = await mcpRpc(setup.anon, token, "tools/list");
    expect(revoked.status).toBe(401);
    expect(revoked.message).toEqual(hint as never);

    const cookieOnly = await mcpRpc(setup.app, null, "tools/list");
    expect(cookieOnly.status).toBe(401);
    expect(cookieOnly.message).toEqual(hint as never);
  });

  test("a disabled user's token is 401 even before it is revoked", async () => {
    expect((await mcpRpc(setup.anon, token, "tools/list")).status).toBe(200);
    await db.update(users).set({ disabledAt: clock }).where(eq(users.id, setup.user.id));

    const refused = await mcpRpc(setup.anon, token, "tools/list");

    expect(refused.status).toBe(401);
    expect(refused.message).toMatchObject({ error: "unauthorized" } as never);
  });

  test("a body over 4 MiB is 413 too_large before anything reads it", async () => {
    const res = await setup.anon.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: { pad: "x".repeat(4 * 1024 * 1024) },
      }),
    });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({
      error: "too_large",
      message: "an MCP request body is at most 4 MiB",
    });
  });

  test("GET and DELETE are 405", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await setup.anon.request("/mcp", {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      expect(await res.json()).toEqual({ error: "method_not_allowed" });
    }
  });

  test("a foreign Origin is 403 and no Origin is served", async () => {
    const foreign = await mcpRpc(
      setup.anon,
      token,
      "tools/list",
      {},
      { origin: "https://evil.example" },
    );
    expect(foreign.status).toBe(403);
    expect(foreign.message).toEqual({ error: "forbidden_origin" } as never);
    expect((await mcpRpc(setup.anon, token, "tools/list")).status).toBe(200);
  });

  test("the 121st tools/call in a minute is a rate_limited tool result with retryAfterSeconds and tools/list is not counted", async () => {
    for (let i = 0; i < 120; i++) {
      if (i % 10 === 0) expect((await mcpRpc(setup.anon, token, "tools/list")).status).toBe(200);
      const call = await callTool(setup.anon, token, "no_such_tool");
      expect(call.body.error).toBe("not_found");
    }
    clock = new Date(clock.getTime() + 20_000);
    const limited = await callTool(setup.anon, token, "get_offer");
    expect(limited.isError).toBe(true);
    expect(limited.body).toMatchObject({ error: "rate_limited", retryAfterSeconds: 40 });
    expect(String(limited.body.hint)).toContain("batch items to make fewer calls");
    expect((await mcpRpc(setup.anon, token, "tools/list")).status).toBe(200);

    clock = new Date(clock.getTime() + 40_000);
    expect((await callTool(setup.anon, token, "get_offer")).isError).toBe(false);
  });

  test("a flood of other requests is 429 with Retry-After", async () => {
    let last = 200;
    for (let i = 0; i < 1201 && last === 200; i++) {
      last = (await mcpRpc(setup.anon, token, "ping")).status;
    }
    expect(last).toBe(429);
    const flooded = await mcpRpc(setup.anon, token, "tools/list");
    expect(flooded.status).toBe(429);
    expect(flooded.headers.get("retry-after")).toBe("60");
  });

  test("an unknown tool name is a not_found tool result naming the tools", async () => {
    const call = await callTool(setup.anon, token, "get_leads");
    expect(call.isError).toBe(true);
    expect(call.body.error).toBe("not_found");
    expect(String(call.body.hint)).toContain("get_offer");
  });
});

describe("tool input errors", () => {
  test("an input over a cap is a tool result with isError, too_many and a hint, not a JSON-RPC error", async () => {
    const slugs = Array.from({ length: 11 }, (_, i) => `service-${i}`);
    const call = await callTool(setup.anon, token, "get_service_details", { slugs });

    expect(call.isError).toBe(true);
    expect(call.body).toMatchObject({
      error: "too_many",
      message: "`slugs`: at most 10 per call; split into calls of ≤ 10",
    });
    expect(call.body.hint).toBe(
      `split into calls of ≤ 10; example: get_service_details ${JSON.stringify({ slugs: slugs.slice(0, 10) })}`,
    );
  });

  test("an unknown field is invalid naming it", async () => {
    const call = await callTool(setup.anon, token, "get_offer", { includeInactiv: true });

    expect(call.isError).toBe(true);
    expect(call.body).toMatchObject({
      error: "invalid",
      fields: [{ field: "includeInactiv", message: "unknown field" }],
    });
    expect(String(call.body.message)).toContain("includeInactiv");
    expect(String(call.body.hint)).toContain('get_offer {"includeInactive":true}');
  });

  test("a wrong type is invalid with the field and the example", async () => {
    const call = await callTool(setup.anon, token, "get_offer", { includeInactive: "yes" });

    expect(call.body).toMatchObject({ error: "invalid", fields: [{ field: "includeInactive" }] });
    expect(String(call.body.hint)).toContain("get_offer");
  });
});

describe("the listed tools", () => {
  test("every listed inputSchema is an object at the root with no top-level anyOf, oneOf or allOf", async () => {
    for (const tool of await listTools()) {
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.additionalProperties).toBe(false);
      for (const key of ["anyOf", "oneOf", "allOf"])
        expect(tool.inputSchema).not.toHaveProperty(key);
    }
  });

  test("a defaulted field is not required", async () => {
    const offer = (await listTools()).find((t) => t.name === "get_offer");
    expect(offer?.inputSchema.properties).toHaveProperty("includeInactive");
    expect((offer?.inputSchema.required as string[] | undefined) ?? []).not.toContain(
      "includeInactive",
    );
  });

  test("every listed tool has a title and its annotations from the design's table", async () => {
    const reads = {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    };
    const overwrites = { ...reads, readOnlyHint: false, destructiveHint: true };
    const expected: Record<string, typeof reads> = {
      get_ready_leads: reads,
      get_lead_brief: reads,
      get_lead_context: reads,
      get_full: reads,
      get_drafts: reads,
      get_offer: reads,
      get_service_details: reads,
      save_drafts: { ...reads, readOnlyHint: false },
      set_who_we_are: overwrites,
      save_services: overwrites,
      set_service_states: overwrites,
      save_customer_profiles: overwrites,
      save_contacts: overwrites,
      list_approvals: reads,
      decide_approval: { ...overwrites, idempotentHint: false },
    };
    const listed = await listTools();
    expect(listed.map((t) => t.name).sort()).toEqual(Object.keys(expected).sort());
    for (const tool of listed) {
      expect(tool.title).toEqual(expect.any(String));
      expect(tool.annotations).toEqual({ title: tool.title, ...expected[tool.name] });
    }
  });

  test("the instructions stay within 2 000 characters and every description within 4 096", async () => {
    const init = await mcpRpc(setup.anon, token, "initialize", {
      protocolVersion: LEGACY_REVISION,
      capabilities: {},
      clientInfo: { name: "legacy", version: "1.0.0" },
    });
    const { instructions } = (init.message?.result ?? {}) as { instructions: string };
    expect(instructions.length).toBeGreaterThan(0);
    expect(instructions.length).toBeLessThanOrEqual(2_000);
    for (const tool of await listTools()) {
      expect(tool.description?.length ?? 0).toBeGreaterThan(0);
      expect(tool.description?.length ?? 0).toBeLessThanOrEqual(4_096);
    }
  });
});

describe("the bearer token in logs", () => {
  test("a request that succeeds, one whose tool throws and one with a revoked token never log the token", async () => {
    const logs = captureLogs();
    setup = await testApp({ now: () => clock, logger: logs.logger });
    db = setup.db;
    const created = await createMcpToken(db, setup.user.id, "Logged", clock);
    if (created === "name_taken") throw new Error("token name taken");
    const revoked = await createMcpToken(db, setup.user.id, "Revoked", clock);
    if (revoked === "name_taken") throw new Error("token name taken");
    await revokeMcpToken(db, setup.user.id, revoked.id, clock);
    await seedService(db, "pentest");
    const [company] = await db
      .insert(companies)
      .values({ domain: "one.example", name: "One" })
      .returning({ id: companies.id });
    await db
      .insert(leads)
      .values({ companyId: company?.id as string, status: "new", statusAt: clock });
    await db.execute(sql`
      CREATE FUNCTION test_refuse_write() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'refused by test'; END $$`);
    await db.execute(sql`
      CREATE TRIGGER test_refuse_draft BEFORE INSERT ON drafts
      FOR EACH ROW EXECUTE FUNCTION test_refuse_write()`);
    try {
      await mcpRpc(setup.anon, created.token, "tools/list");
      const failed = await callTool(setup.anon, created.token, "save_drafts", {
        items: [
          {
            leadId: "one.example",
            serviceSlug: "pentest",
            roleKind: "technical",
            channels: { email: { subject: "Hi", body: "Body" } },
          },
        ],
      });
      expect(failed.text).toContain("no_contact");
      const contact = await callTool(setup.anon, created.token, "save_contacts", {
        items: [{ leadId: "one.example", name: "Ben", knownPersonally: true }],
      });
      const [saved] = contact.body.items as { contactId: string }[];
      await callTool(setup.anon, created.token, "save_drafts", {
        items: [
          {
            leadId: "one.example",
            serviceSlug: "pentest",
            roleKind: "technical",
            contactId: saved?.contactId,
            channels: { email: { subject: "Hi", body: "Body" } },
          },
        ],
      });
      await mcpRpc(setup.anon, revoked.token, "tools/list");
    } finally {
      await db.execute(sql`DROP TRIGGER test_refuse_draft ON drafts`);
      await db.execute(sql`DROP FUNCTION test_refuse_write()`);
    }

    expect(logs.records().some((r) => r.msg === "mcp item failed")).toBe(true);
    for (const line of logs.lines) {
      expect(line).not.toContain(created.token);
      expect(line).not.toContain(revoked.token);
    }
  });
});
