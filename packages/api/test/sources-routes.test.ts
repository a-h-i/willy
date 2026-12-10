import { beforeEach, describe, expect, test } from "bun:test";
import { DEFAULT_FILTERS, type SourceView, TENDER_SELECTION_DEFAULT } from "@willy/shared";
import type { Db } from "../src/db/client";
import { sourceRuns } from "../src/db/schema";
import { seedSources } from "../src/sources/seed";
import { resetDb, seedUser, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
let app: App;
let db: Db;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const list = async () => (await (await send("GET", "/sources")).json()) as SourceView[];

const listConfig = {
  url: "https://example.com/list.md",
  format: "markdown",
  columns: { name: "Company", domain: "Domain" },
  extraColumns: [],
};

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => NOW }));
  await seedSources(db);
});

describe("source routes", () => {
  test("seeded sources are listed, disabled but for the Manual source", async () => {
    const all = await list();
    expect(all.map((s) => s.name).sort()).toEqual([
      "EU GovTech catalogue",
      "EuropeanRemote",
      "HN Who is hiring",
      "Manual",
      "Show HN",
      "TED (RO, GR, IE)",
      "UK Contracts Finder",
      "UK Find a Tender",
      "YC directory",
    ]);
    expect(all.filter((s) => s.enabled).map((s) => s.kind)).toEqual(["manual"]);
    expect(all.every((s) => s.filterVersion === 1 && s.lastRun === null)).toBe(true);
    await seedSources(db);
    expect(await list()).toHaveLength(9);
  });

  test("the Manual source is seeded once, enabled, weight 1", async () => {
    await seedSources(db);
    const manual = (await list()).filter((s) => s.kind === "manual");
    expect(manual).toHaveLength(1);
    expect(manual[0]).toMatchObject({ name: "Manual", enabled: true, weight: 1, config: {} });
  });

  test("the Manual source takes the next name when Manual is taken", async () => {
    await resetDb(db);
    await seedUser(db);
    await send("POST", "/sources", { name: "Manual", config: listConfig });
    await seedSources(db);
    const manual = (await list()).filter((s) => s.kind === "manual");
    expect(manual.map((s) => s.name)).toEqual(["Added by hand"]);
  });

  test("the Manual source cannot be deleted", async () => {
    const manual = (await list()).find((s) => s.kind === "manual");
    const refused = await send("DELETE", `/sources/${manual?.id}`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "seeded_source" });
  });

  test("the Manual source refuses schedule and filters but saves name and weight", async () => {
    const manual = (await list()).find((s) => s.kind === "manual");
    const path = `/sources/${manual?.id}`;
    const refused = await send("PUT", path, { intervalMinutes: 60 });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { issues: unknown[] }).issues).toEqual([
      expect.objectContaining({ path: ["intervalMinutes"] }),
    ]);
    const saved = await send("PUT", path, { weight: 0.5, name: "By hand" });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ weight: 0.5, name: "By hand" });
  });

  test("a fresh database gets the current seeded defaults", async () => {
    const all = await list();
    const named = (name: string) => all.find((s) => s.name === name);
    expect(named("EuropeanRemote")).toMatchObject({
      intervalMinutes: 10080,
      config: { resolver: "europeanremote", columns: { domain: "Company" } },
    });
    expect(named("EU GovTech catalogue")).toMatchObject({
      enabled: false,
      config: { format: "csv", columns: { status: "Status" } },
    });
    expect(named("YC directory")?.filters).toMatchObject({
      regionsInclude: [
        "Europe",
        "United States of America",
        "America / Canada",
        "Canada",
        "Remote",
        "Fully Remote",
        "Partly Remote",
      ],
      maxAgeDays: 730,
    });
    expect(named("TED (RO, GR, IE)")).toMatchObject({
      kind: "ted",
      enabled: false,
      maxNewPerRun: 200,
      config: { ...TENDER_SELECTION_DEFAULT, countries: ["RO", "GR", "IE"] },
    });
  });

  test("a TED source's cap and config are edited like any source's; a bad country is refused", async () => {
    const ted = (await list()).find((s) => s.kind === "ted");
    const path = `/sources/${ted?.id}`;

    const capped = await send("PUT", path, { maxNewPerRun: 5 });
    expect(capped.status).toBe(200);
    expect(await capped.json()).toMatchObject({ maxNewPerRun: 5 });
    const config = { ...TENDER_SELECTION_DEFAULT, roles: ["buyer"], countries: ["RO"] };
    const edited = await send("PUT", path, { config });
    expect(await edited.json()).toMatchObject({ config });
    const bad = await send("PUT", path, { config: { ...config, countries: ["ROU"] } });
    expect(bad.status).toBe(400);
  });

  test("a refused config names its issues under config, with the schema's own words", async () => {
    const ted = (await list()).find((s) => s.kind === "ted");
    const config = { ...TENDER_SELECTION_DEFAULT, countries: ["RO"] };
    const send400 = async (changes: Record<string, unknown>) => {
      const res = await send("PUT", `/sources/${ted?.id}`, { config: { ...config, ...changes } });
      expect(res.status).toBe(400);
      return ((await res.json()) as { issues: { path: unknown[]; message: string }[] }).issues;
    };
    expect(await send400({ countries: ["ROU"] })).toEqual([
      expect.objectContaining({
        path: ["config", "countries", 0],
        message: "Countries are two capital letters, such as RO.",
      }),
    ]);
    expect(await send400({ cpv: ["7240000"] })).toEqual([
      expect.objectContaining({ path: ["config", "cpv", 0], message: "CPV codes are 8 digits." }),
    ]);
    expect(await send400({ cpv: Array.from({ length: 51 }, () => "72400000") })).toEqual([
      expect.objectContaining({ path: ["config", "cpv"], message: "At most 50 CPV codes." }),
    ]);
    expect(await send400({ roles: [] })).toEqual([
      expect.objectContaining({ path: ["config", "roles"], message: "Pick at least one role." }),
    ]);
  });

  test("seeding does not overwrite a user's edits", async () => {
    const yc = (await list()).find((s) => s.kind === "yc");
    await send("PUT", `/sources/${yc?.id}`, { enabled: true, intervalMinutes: 60 });
    await seedSources(db);
    expect((await list()).find((s) => s.kind === "yc")).toMatchObject({
      enabled: true,
      intervalMinutes: 60,
    });
  });

  test("editing filters bumps filterVersion only when they change", async () => {
    const show = (await list()).find((s) => s.name === "Show HN");
    const path = `/sources/${show?.id}`;
    const same = await send("PUT", path, { filters: DEFAULT_FILTERS, enabled: true });
    expect((await same.json()) as SourceView).toMatchObject({ filterVersion: 1, enabled: true });
    const changed = await send("PUT", path, { filters: { ...DEFAULT_FILTERS, maxTeamSize: 10 } });
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({
      filterVersion: 2,
      filters: { maxTeamSize: 10 },
    });
  });

  test("list source config is validated", async () => {
    const created = await send("POST", "/sources", {
      name: "Mine",
      config: listConfig,
    });
    expect(created.status).toBe(201);
    const view = (await created.json()) as SourceView;
    expect(view).toMatchObject({ kind: "list", enabled: false, intervalMinutes: 1440 });

    const missing = await send("POST", "/sources", {
      name: "Bad",
      config: { ...listConfig, columns: { name: "Company" } },
    });
    expect(missing.status).toBe(400);
    const badEdit = await send("PUT", `/sources/${view.id}`, {
      config: { ...listConfig, columns: { name: "Company" } },
    });
    expect(badEdit.status).toBe(400);
    expect(await badEdit.json()).toMatchObject({ error: "invalid_request" });
    const dup = await send("POST", "/sources", { name: "Mine", config: listConfig });
    expect(dup.status).toBe(409);
  });

  test("only list sources can be deleted", async () => {
    const yc = (await list()).find((s) => s.kind === "yc");
    const refused = await send("DELETE", `/sources/${yc?.id}`);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "seeded_source" });
    const eu = (await list()).find((s) => s.kind === "list");
    expect((await send("DELETE", `/sources/${eu?.id}`)).status).toBe(204);
    expect((await send("DELETE", `/sources/${eu?.id}`)).status).toBe(404);
  });

  test("the list shows the latest run", async () => {
    const yc = (await list()).find((s) => s.kind === "yc");
    await db.insert(sourceRuns).values([
      { sourceId: yc?.id ?? "", startedAt: new Date("2026-11-01T00:00:00Z"), found: 1 },
      {
        sourceId: yc?.id ?? "",
        startedAt: new Date("2026-11-02T00:00:00Z"),
        finishedAt: new Date("2026-11-02T00:01:00Z"),
        found: 5,
        dropped: 2,
        created: 3,
        dropReasons: { blocklisted: 2 },
      },
    ]);
    expect((await list()).find((s) => s.kind === "yc")?.lastRun).toEqual({
      startedAt: "2026-11-02T00:00:00.000Z",
      finishedAt: "2026-11-02T00:01:00.000Z",
      found: 5,
      dropped: 2,
      created: 3,
      merged: 0,
      dropReasons: { blocklisted: 2 },
    });
  });

  test("the blocklist is replaced, normalised and deduplicated", async () => {
    expect(await (await send("GET", "/settings/blocklist")).json()).toEqual({ domains: [] });
    const put = await send("PUT", "/settings/blocklist", {
      domains: [" Example.com ", "example.com", "foo.io"],
    });
    expect(await put.json()).toEqual({ domains: ["example.com", "foo.io"] });
    expect(await (await send("GET", "/settings/blocklist")).json()).toEqual({
      domains: ["example.com", "foo.io"],
    });
  });

  test("source weight round-trips", async () => {
    const yc = (await list()).find((s) => s.kind === "yc") as SourceView;
    expect(yc.weight).toBe(1);
    const res = await send("PUT", `/sources/${yc.id}`, { weight: 0.4 });
    expect(((await res.json()) as SourceView).weight).toBe(0.4);
    expect((await list()).find((s) => s.id === yc.id)?.weight).toBe(0.4);
    expect((await send("PUT", `/sources/${yc.id}`, { weight: 1.5 })).status).toBe(400);
  });
});
