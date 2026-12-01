import { beforeEach, describe, expect, test } from "bun:test";
import type { Rule, Service, ServiceEvaluationView, ServicesBundle } from "@willy/shared";
import type { Db } from "../src/db/client";
import { companies, ruleResults, services, signalFlags, signals } from "../src/db/schema";
import { seedServices } from "../src/services/seed";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;

const json = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const svc = (slug: string, over: Partial<Service> = {}): Service => ({
  slug,
  name: `Service ${slug}`,
  pitch: "pitch",
  priceNotes: "",
  targetSignals: ["a"],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: true,
  rules: [],
  llmThreshold: 25,
  ...over,
});

const bundle = (list: Service[], over: Record<string, unknown> = {}) => ({
  kind: "willy.services",
  version: 1,
  exportedAt: new Date().toISOString(),
  services: list,
  ...over,
});

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};

const count = async () => (await db.select().from(services)).length;

beforeEach(async () => {
  ({ app, db } = await testApp());
});

describe("services", () => {
  test("seed creates the three services once", async () => {
    await seedServices(db);
    await seedServices(db);
    expect(await count()).toBe(3);
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.map((s) => s.slug)).toEqual([
      "production-readiness",
      "data-sovereignty",
      "own-your-stack",
    ]);
  });

  test("create, update and delete a service", async () => {
    const created = await json("POST", "/services", svc("alpha"));
    expect(created.status).toBe(201);
    expect((await json("POST", "/services", svc("alpha"))).status).toBe(409);

    const updated = await json("PUT", "/services/alpha", svc("alpha", { name: "Renamed" }));
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as Service).name).toBe("Renamed");
    expect((await json("PUT", "/services/alpha", svc("beta"))).status).toBe(400);
    expect((await json("PUT", "/services/nope", svc("nope"))).status).toBe(404);

    expect((await json("DELETE", "/services/alpha")).status).toBe(204);
    expect(await count()).toBe(0);
    expect((await json("DELETE", "/services/alpha")).status).toBe(404);
  });

  test("export then import into an empty db round-trips", async () => {
    await seedServices(db);
    const res = await json("GET", "/services/export");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="willy-services.json"',
    );
    const exported = (await res.json()) as ServicesBundle;
    expect(exported.kind).toBe("willy.services");

    ({ app, db } = await testApp());
    const imported = await json("POST", "/services/import", exported);
    expect(imported.status).toBe(200);
    expect(await imported.json()).toEqual({ created: 3, updated: 0 });
    const again = (await (await json("GET", "/services/export")).json()) as ServicesBundle;
    expect(again.services).toEqual(exported.services);
  });

  test("import is all-or-nothing", async () => {
    await json("POST", "/services", svc("keep"));
    const bad = [
      bundle([svc("new-one"), svc("Bad Slug")]),
      bundle([svc("dup-one"), svc("dup-one")]),
      bundle([svc("v-two")], { version: 3 }),
    ];
    for (const body of bad) {
      const res = await json("POST", "/services/import", body);
      expect(res.status).toBe(400);
      const err = (await res.json()) as { error: string; issues: unknown[] };
      expect(err.error).toBe("invalid_request");
      expect(err.issues.length).toBeGreaterThan(0);
    }
    expect(await count()).toBe(1);
  });

  test("import updates existing slugs and creates new ones", async () => {
    await json("POST", "/services", svc("one"));
    await json("POST", "/services", svc("two"));
    const res = await json(
      "POST",
      "/services/import",
      bundle([svc("one", { name: "One v2" }), svc("two", { name: "Two v2" }), svc("three")]),
    );
    expect(await res.json()).toEqual({ created: 1, updated: 2 });
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.find((s) => s.slug === "one")?.name).toBe("One v2");
    expect(list).toHaveLength(3);
  });

  test("saving a rule with an unknown field returns invalid_rule with the checker message at rules.0.filter", async () => {
    const bad = svc("alpha", { rules: [{ ...MX_GOOGLE, filter: "s.nonsense == 1" }] });
    const created = await json("POST", "/services", bad);
    expect(created.status).toBe(400);
    const err = (await created.json()) as {
      error: string;
      issues: { path: (string | number)[]; message: string }[];
    };
    expect(err.error).toBe("invalid_rule");
    expect(err.issues[0]?.path).toEqual(["rules", 0, "filter"]);
    expect(err.issues[0]?.message).toContain("nonsense");

    await json("POST", "/services", svc("beta"));
    expect((await json("PUT", "/services/beta", { ...bad, slug: "beta" })).status).toBe(400);
    const imported = await json("POST", "/services/import", bundle([bad], { version: 2 }));
    expect(imported.status).toBe(400);
    expect(((await imported.json()) as { error: string }).error).toBe("invalid_rule");
    expect(await count()).toBe(1);
  });

  test("export writes bundle version 2 with rules; a v1 import keeps existing behaviour", async () => {
    await json("POST", "/services", svc("one", { rules: [MX_GOOGLE], llmThreshold: 40 }));
    const exported = (await (await json("GET", "/services/export")).json()) as ServicesBundle;
    expect(exported.version).toBe(2);
    expect(exported.services[0]?.rules).toEqual([MX_GOOGLE]);

    const res = await json(
      "POST",
      "/services/import",
      bundle([svc("one", { name: "One v1" }), svc("fresh")]),
    );
    expect(await res.json()).toEqual({ created: 1, updated: 1 });
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.find((s) => s.slug === "one")).toMatchObject({
      name: "One v1",
      rules: [MX_GOOGLE],
      llmThreshold: 40,
    });
    expect(list.find((s) => s.slug === "fresh")).toMatchObject({ rules: [], llmThreshold: 25 });

    await json("POST", "/services/import", bundle([svc("one", { rules: [] })], { version: 2 }));
    const v2 = (await (await json("GET", "/services")).json()) as Service[];
    expect(v2.find((s) => s.slug === "one")?.rules).toEqual([]);
  });

  test("preview scores a company with unsaved rules", async () => {
    await json("POST", "/services", svc("alpha", { rules: [] }));
    const [co] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    const companyId = co?.id as string;
    const rows = [
      { type: "mx_provider", step: "dns", value: { provider: "Google" }, key: "mx-g" },
      { type: "mx_provider", step: "dns", value: { provider: "Fastmail" }, key: "mx-f" },
    ] as const;
    await db.insert(signals).values(
      rows.map((r) => ({
        companyId,
        ...r,
        url: "https://loman.example",
        strength: "medium" as const,
        observedAt: new Date("2026-12-01T08:00:00Z"),
      })),
    );
    await db.insert(signalFlags).values({
      companyId,
      signalKey: "mx-f",
      signalType: "mx_provider",
    });
    const rule = { ...MX_GOOGLE, filter: 's.type == "mx_provider"', effect: { points: 10 } };
    const res = await json("POST", "/services/alpha/rules/preview", {
      rules: [rule],
      llmThreshold: 5,
      companyId,
    });
    expect(res.status).toBe(200);
    const view = (await res.json()) as ServiceEvaluationView;
    expect(view).toMatchObject({ serviceSlug: "alpha", score: 10, threshold: 5, passed: true });
    expect(view.matches[0]?.signals.map((s) => s.key)).toEqual(["mx-g"]);
    expect(await db.select().from(ruleResults)).toHaveLength(0);
    const stored = (await (await json("GET", "/services")).json()) as Service[];
    expect(stored[0]?.rules).toEqual([]);

    const bad = await json("POST", "/services/alpha/rules/preview", {
      rules: [{ ...rule, filter: "nope(" }],
      llmThreshold: 5,
      companyId,
    });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_rule");
    const gone = await json("POST", "/services/alpha/rules/preview", {
      rules: [],
      llmThreshold: 5,
      companyId: crypto.randomUUID(),
    });
    expect(gone.status).toBe(404);
  });

  test("service requalify returns the queued count and skips aggregated by reason", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE] }));
    expect(await (await json("POST", "/services/alpha/requalify")).json()).toEqual({
      queued: 0,
      skipped: [],
    });
    expect((await json("POST", "/services/nope/requalify")).status).toBe(404);
  });
});
