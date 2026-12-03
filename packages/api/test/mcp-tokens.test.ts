import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { userTokens } from "../src/db/schema";
import {
  authenticateMcpToken,
  createMcpToken,
  MCP_TOKEN_PREFIX,
  revokeMcpToken,
} from "../src/users/mcp-tokens";
import { captureLogs, testApp } from "./helpers";

type Setup = Awaited<ReturnType<typeof testApp>>;
type Created = { id: string; name: string; createdAt: string; lastUsedAt: null; token: string };

const BIFF = { name: "Biff Loman", email: "biff@loman.example" };

let setup: Setup;
let db: Db;
let logs: ReturnType<typeof captureLogs>;
let clock: Date;

const json = (method: string, body?: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

type Request = Setup["app"]["request"];

const create = async (name: string, request: Request = setup.app.request) => {
  const res = await request("/account/mcp-tokens", json("POST", { name }));
  expect(res.status).toBe(201);
  return (await res.json()) as Created;
};

const list = async (request: Request = setup.app.request) => {
  const res = await request("/account/mcp-tokens");
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, unknown>[];
};

const revoke = (id: string, request: Request = setup.app.request) =>
  request(`/account/mcp-tokens/${id}`, { method: "DELETE" });

const sha256 = (s: string) => new Bun.CryptoHasher("sha256").update(s).digest("hex");

const lines = (msg: string) => logs.records().filter((r) => r.msg === msg);

beforeEach(async () => {
  logs = captureLogs("debug");
  clock = new Date(Date.now() + 60_000);
  setup = await testApp({ logger: logs.logger, now: () => clock });
  db = setup.db;
});

describe("creating and using MCP tokens", () => {
  test("a created token authenticates as its user with the token's name as via", async () => {
    const created = await create("  Claude Code ");

    expect(created).toEqual({
      id: expect.any(String),
      name: "Claude Code",
      createdAt: clock.toISOString(),
      lastUsedAt: null,
      token: expect.stringMatching(/^willy_mcp_[A-Za-z0-9_-]{43}$/),
    });
    expect(created.token.startsWith(MCP_TOKEN_PREFIX)).toBe(true);
    expect(await authenticateMcpToken(db, created.token, clock)).toEqual({
      userId: setup.user.id,
      userName: "Linda Loman",
      tokenId: created.id,
      via: "Claude Code",
    });
    expect(lines("mcp token created")).toMatchObject([
      { level: 30, userId: setup.user.id, tokenId: created.id },
    ]);
    expect(logs.lines.join("\n")).not.toContain(created.token);
  });

  test("only the hash is stored", async () => {
    const created = await create("Claude Code");

    const rows = await db.select().from(userTokens);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(sha256(created.token));
    expect(JSON.stringify(rows)).not.toContain(created.token.slice(MCP_TOKEN_PREFIX.length));
    const listed = await list();
    expect(listed).toEqual([
      { id: created.id, name: "Claude Code", createdAt: clock.toISOString(), lastUsedAt: null },
    ]);
  });

  test("a token that was never issued or is malformed does not authenticate", async () => {
    const created = await create("Claude Code");

    for (const token of ["", MCP_TOKEN_PREFIX, `${created.token}x`, created.token.slice(0, -1)]) {
      expect(await authenticateMcpToken(db, token, clock)).toBeNull();
    }
  });

  test("an empty or overlong name is 400", async () => {
    for (const name of ["   ", "x".repeat(61)]) {
      const res = await setup.app.request("/account/mcp-tokens", json("POST", { name }));
      expect(res.status).toBe(400);
    }
    expect(await list()).toEqual([]);
  });

  test("the list is newest first", async () => {
    const first = await create("Claude Code");
    clock = new Date(clock.getTime() + 1_000);
    const second = await create("Codex");

    expect((await list()).map((t) => t.id)).toEqual([second.id, first.id]);
  });
});

describe("revoking MCP tokens", () => {
  test("a revoked token does not authenticate", async () => {
    const created = await create("Claude Code");

    const res = await revoke(created.id);

    expect(res.status).toBe(204);
    expect(await authenticateMcpToken(db, created.token, clock)).toBeNull();
    expect(await list()).toEqual([]);
    expect(lines("mcp token revoked")).toMatchObject([
      { level: 30, userId: setup.user.id, tokenId: created.id },
    ]);
    const [first] = await db.select().from(userTokens).where(eq(userTokens.id, created.id));

    clock = new Date(clock.getTime() + 1_000);
    expect((await revoke(created.id)).status).toBe(204);
    expect(await revokeMcpToken(db, setup.user.id, created.id, clock)).toBe("unchanged");
    const [again] = await db.select().from(userTokens).where(eq(userTokens.id, created.id));
    expect(again?.revokedAt).toEqual(first?.revokedAt ?? null);
    expect(lines("mcp token revoked")).toHaveLength(1);
    expect((await revoke(crypto.randomUUID())).status).toBe(404);
    expect(logs.lines.join("\n")).not.toContain(created.token);
  });

  test("a disabled user's tokens stop working and stay revoked after re-enabling", async () => {
    const biff = await setup.signIn(BIFF.name, BIFF.email);
    const created = await create("Claude Code", biff.request);
    expect(await authenticateMcpToken(db, created.token, clock)).not.toBeNull();

    const disabled = await setup.app.request(`/users/${biff.user.id}/disable`, { method: "POST" });
    expect(disabled.status).toBe(204);
    expect(await authenticateMcpToken(db, created.token, clock)).toBeNull();

    const enabled = await setup.app.request(`/users/${biff.user.id}/enable`, { method: "POST" });
    expect(enabled.status).toBe(204);
    expect(await authenticateMcpToken(db, created.token, clock)).toBeNull();
    const [row] = await db.select().from(userTokens).where(eq(userTokens.id, created.id));
    expect(row?.revokedAt).toEqual(clock);
  });

  test("a user cannot list or revoke another user's token", async () => {
    const biff = await setup.signIn(BIFF.name, BIFF.email);
    const biffs = await create("Claude Code", biff.request);

    expect(await list()).toEqual([]);
    const res = await revoke(biffs.id);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(await authenticateMcpToken(db, biffs.token, clock)).toMatchObject({
      userId: biff.user.id,
    });
    expect((await list(biff.request)).map((t) => t.id)).toEqual([biffs.id]);
  });

  test("a second unrevoked token with the same name is name_taken and the name is free after revoking", async () => {
    const first = await create("Claude Code");

    const taken = await setup.app.request(
      "/account/mcp-tokens",
      json("POST", { name: "Claude Code " }),
    );
    expect(taken.status).toBe(409);
    expect(await taken.json()).toEqual({ error: "name_taken" });
    expect(await createMcpToken(db, setup.user.id, "Claude Code", clock)).toBe("name_taken");

    const biff = await setup.signIn(BIFF.name, BIFF.email);
    await create("Claude Code", biff.request);

    expect((await revoke(first.id)).status).toBe(204);
    const again = await create("Claude Code");
    expect(again.id).not.toBe(first.id);
  });

  test("two creates with one name at once: one is created, the other is name_taken", async () => {
    const outcomes = await Promise.all([
      createMcpToken(db, setup.user.id, "Claude Code", clock),
      createMcpToken(db, setup.user.id, "Claude Code", clock),
    ]);

    expect(outcomes.filter((o) => o === "name_taken")).toHaveLength(1);
    expect(await list()).toHaveLength(1);
  });
});

describe("last used", () => {
  test("last used moves at most once a minute", async () => {
    const created = await create("Claude Code");
    const t0 = new Date(clock.getTime() + 5_000);
    const lastUsed = async () => (await list())[0]?.lastUsedAt;

    await authenticateMcpToken(db, created.token, t0);
    expect(await lastUsed()).toBe(t0.toISOString());

    await authenticateMcpToken(db, created.token, new Date(t0.getTime() + 59_000));
    expect(await lastUsed()).toBe(t0.toISOString());

    const later = new Date(t0.getTime() + 61_000);
    await authenticateMcpToken(db, created.token, later);
    expect(await lastUsed()).toBe(later.toISOString());
  });
});
