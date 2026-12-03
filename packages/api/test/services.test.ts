import { beforeEach, describe, expect, test } from "bun:test";
import type {
  CompanyFacts,
  QualifyFitPayload,
  Rule,
  Service,
  ServiceEvaluationView,
  ServicesBundle,
} from "@willy/shared";
import { checkRules, type EvalSignal, evaluateRules } from "@willy/shared/cel";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  companies,
  fits,
  jobs,
  leads,
  leadTransitions,
  ruleResults,
  services,
  signalFlags,
  signals,
} from "../src/db/schema";
import { sweepSettledFits } from "../src/qualify/sweep";
import { evaluateCompany } from "../src/rules/evaluate";
import { sweepRules } from "../src/rules/sweep";
import { importServices } from "../src/services/repo";
import { STARTER_RULES, seedServices, seedStarterRules } from "../src/services/seed";
import { ACTIVATED_AT, heldTransaction, insertFit, lockWaits, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;

const json = async (method: string, path: string, body?: unknown) =>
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

    const updated = await json("PATCH", "/services/alpha", { name: "Renamed" });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as Service).name).toBe("Renamed");

    expect((await json("DELETE", "/services/alpha")).status).toBe(204);
    expect(await count()).toBe(0);
    expect((await json("DELETE", "/services/alpha")).status).toBe(404);
  });

  test("saving and importing reject blank and duplicate tags, and trim the rest", async () => {
    for (const bad of [{ targetSignals: ["a", " "] }, { disqualifiers: ["b", "b"] }]) {
      expect((await json("POST", "/services", svc("tagged", bad))).status).toBe(400);
      expect((await json("POST", "/services/import", bundle([svc("tagged", bad)]))).status).toBe(
        400,
      );
    }
    expect(await count()).toBe(0);

    const created = await json("POST", "/services", svc("tagged", { targetSignals: [" a "] }));
    expect(((await created.json()) as Service).targetSignals).toEqual(["a"]);
  });

  describe("PATCH /services/{slug}", () => {
    const STORED_BAD = { targetSignals: ["x".repeat(300), "dup", "dup"] };

    test("changes only the fields it sends", async () => {
      await json("POST", "/services", svc("alpha", { pitch: "keep me" }));

      const res = await json("PATCH", "/services/alpha", { name: "Renamed" });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ...svc("alpha", { name: "Renamed", pitch: "keep me", active: false }),
        activatedAt: null,
      });
    });

    test("fields it leaves out keep their stored values, including rules and threshold", async () => {
      await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 40 }));

      const res = await json("PATCH", "/services/alpha", { name: "Renamed" });

      expect(await res.json()).toEqual({
        ...svc("alpha", { name: "Renamed", rules: [MX_GOOGLE], llmThreshold: 40, active: false }),
        activatedAt: null,
      });
    });

    test("a service with stored tags that break the tag rules can still be toggled and have its rules saved", async () => {
      await json("POST", "/services", svc("alpha"));
      await db.update(services).set(STORED_BAD).where(eq(services.slug, "alpha"));

      const toggled = await json("PATCH", "/services/alpha", { active: false });
      const ruled = await json("PATCH", "/services/alpha", {
        rules: [MX_GOOGLE],
        llmThreshold: 40,
      });

      expect(toggled.status).toBe(200);
      expect(ruled.status).toBe(200);
      const [row] = await db.select().from(services).where(eq(services.slug, "alpha"));
      expect(row).toMatchObject({ active: false, llmThreshold: 40, ...STORED_BAD });
    });

    test("the tag rules still apply to tags it sends, and rules are checked", async () => {
      await json("POST", "/services", svc("alpha"));

      expect((await json("PATCH", "/services/alpha", { targetSignals: ["a", "a"] })).status).toBe(
        400,
      );
      const bad = await json("PATCH", "/services/alpha", {
        rules: [{ ...MX_GOOGLE, label: "" }],
      });
      expect(bad.status).toBe(400);
      expect((await json("PATCH", "/services/alpha", { slug: "beta" })).status).toBe(400);
      expect((await json("PATCH", "/services/nope", { active: false })).status).toBe(404);
    });

    test("stamps rulesUpdatedAt only when rules, threshold or active change", async () => {
      await json("POST", "/services", svc("alpha"));
      const LONG_AGO = new Date("2020-01-01T00:00:00Z");
      const stamp = async () =>
        (await db.select().from(services).where(eq(services.slug, "alpha")))[0]?.rulesUpdatedAt;
      await json("PATCH", "/services/alpha", { active: true });
      await db.update(services).set({ rulesUpdatedAt: LONG_AGO });

      await json("PATCH", "/services/alpha", {
        name: "Service alpha",
        active: true,
        llmThreshold: 25,
      });
      expect(await stamp()).toEqual(LONG_AGO);
      await json("PATCH", "/services/alpha", { active: false });

      expect((await stamp())?.getTime()).toBeGreaterThan(LONG_AGO.getTime());
    });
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
    const patched = await json("PATCH", "/services/beta", { rules: bad.rules });
    expect(patched.status).toBe(400);
    const patchErr = (await patched.json()) as { error: string; issues: { path: unknown[] }[] };
    expect(patchErr.error).toBe("invalid_rule");
    expect(patchErr.issues[0]?.path).toEqual(["rules", 0, "filter"]);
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

    await json(
      "POST",
      "/services/import",
      bundle([svc("one", { name: "One v1", rules: [] })], { version: 2 }),
    );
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
    await json("PATCH", "/services/alpha", { active: true });
    expect(await (await json("POST", "/services/alpha/requalify")).json()).toEqual({
      queued: 0,
      skipped: [],
    });
    expect((await json("POST", "/services/nope/requalify")).status).toBe(404);
  });

  test("every starter rule passes checkRules", () => {
    for (const { rules } of Object.values(STARTER_RULES)) expect(checkRules(rules)).toEqual([]);
  });

  test("seeding fills empty rules, bumps rulesUpdatedAt and leaves edited rules alone", async () => {
    await seedServices(db);
    await db
      .update(services)
      .set({ rules: [MX_GOOGLE] })
      .where(eq(services.slug, "own-your-stack"));
    const before = await db.select().from(services);
    await seedStarterRules(db);
    const after = await db.select().from(services);
    const by = (rows: typeof after, slug: string) => rows.find((r) => r.slug === slug);
    expect(by(after, "own-your-stack")?.rules).toEqual([MX_GOOGLE]);
    for (const slug of ["production-readiness", "data-sovereignty"]) {
      const row = by(after, slug);
      const old = by(before, slug);
      if (!row || !old || !STARTER_RULES[slug]) throw new Error(`missing ${slug}`);
      expect(row.rules).toEqual(STARTER_RULES[slug].rules);
      expect(row.rulesUpdatedAt.getTime()).toBeGreaterThan(old.rulesUpdatedAt.getTime());
    }
  });

  test("a service whose starter rules were cleared is not refilled", async () => {
    await seedServices(db);
    await seedStarterRules(db);
    await db.update(services).set({ rules: [] }).where(eq(services.slug, "data-sovereignty"));
    await seedStarterRules(db);
    const [row] = await db.select().from(services).where(eq(services.slug, "data-sovereignty"));
    expect(row?.rules).toEqual([]);
  });

  describe("starter rule evaluation", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const base = {
      url: "https://salesman.example",
      observedAt: at,
      firstSeenAt: at,
      strength: "strong" as const,
    };
    const trustPage: EvalSignal = {
      ...base,
      key: "page:trust",
      type: "page",
      step: "pages",
      value: { kind: "trust" },
    };
    const jobPost = (keywords: string[]): EvalSignal => ({
      ...base,
      key: `job_post:${keywords.join("-")}`,
      type: "job_post",
      step: "jobs",
      value: { board: "lever", title: "Engineer", keywords },
    });

    const evaluate = (slug: string, signals: EvalSignal[], facts: CompanyFacts) => {
      const starter = STARTER_RULES[slug];
      if (!starter) throw new Error(`no starter rules for ${slug}`);
      return evaluateRules(starter.rules, starter.llmThreshold, signals, facts, {}, new Date(at));
    };

    test("a fixture company with a SOC 2 job post and a trust page passes data-sovereignty", () => {
      const result = evaluate("data-sovereignty", [trustPage, jobPost(["SOC 2"])], {
        teamSize: 12,
      });
      expect(result.passed).toBe(true);
      expect(result.score).toBe(45);
    });

    test("a small, recent company with no technical signal does not pass production-readiness", () => {
      const result = evaluate("production-readiness", [], { teamSize: 8, foundedYear: 2025 });
      expect(result.score).toBe(25);
      expect(result.passed).toBe(false);
    });

    test("a generic platform job post alone does not pass own-your-stack", () => {
      const result = evaluate("own-your-stack", [jobPost(["platform"])], { teamSize: 20 });
      expect(result.passed).toBe(false);
    });

    test("a team of 60 is disqualified for every starter service", () => {
      for (const slug of Object.keys(STARTER_RULES)) {
        const result = evaluate(slug, [trustPage, jobPost(["SOC 2", "DevOps"])], {
          teamSize: 60,
          region: "europe",
        });
        expect(result.disqualified).toBe(true);
        expect(result.passed).toBe(false);
      }
    });
  });
});

describe("service lifecycle", () => {
  type View = Service & { activatedAt: string | null };
  const view = async (res: Response) => (await res.json()) as View;
  const stored = async (slug: string) =>
    (await db.select().from(services).where(eq(services.slug, slug)))[0];

  test("a new service is inactive whatever it is sent", async () => {
    const res = await json("POST", "/services", svc("alpha", { active: true }));

    expect(res.status).toBe(201);
    expect(await view(res)).toMatchObject({ active: false, activatedAt: null });
    expect(await stored("alpha")).toMatchObject({ active: false, activatedAt: null });
  });

  test("a draft is fully editable and can be deleted; after a rules sweep ran over companies with signals it had no rule result or fit, and none exists after the delete", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 5 }));
    const [co] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning({ id: companies.id });
    if (!co) throw new Error("company not created");
    await db.insert(signals).values({
      companyId: co.id,
      type: "mx_provider",
      step: "dns",
      value: { provider: "Google" },
      key: "mx-g",
      url: "https://loman.example",
      strength: "medium",
      observedAt: new Date("2026-12-01T08:00:00Z"),
    });

    const edited = await json("PATCH", "/services/alpha", {
      name: "Renamed",
      pitch: "New pitch",
      targetSignals: ["b", "c"],
      disqualifiers: ["d"],
    });
    expect(edited.status).toBe(200);
    expect(await view(edited)).toMatchObject({
      name: "Renamed",
      pitch: "New pitch",
      targetSignals: ["b", "c"],
      disqualifiers: ["d"],
      activatedAt: null,
    });
    expect(await sweepRules(db, new Date())).toBe(1);
    expect(await db.select().from(ruleResults)).toHaveLength(0);
    expect(await db.select().from(fits)).toHaveLength(0);

    expect((await json("DELETE", "/services/alpha")).status).toBe(204);
    expect(await count()).toBe(0);
    expect(await db.select().from(ruleResults)).toHaveLength(0);
    expect(await db.select().from(fits)).toHaveLength(0);
  });

  test("activating sets activatedAt once and deactivating keeps it", async () => {
    await json("POST", "/services", svc("alpha"));

    const first = await view(await json("PATCH", "/services/alpha", { active: true }));
    expect(first.active).toBe(true);
    expect(first.activatedAt).not.toBeNull();
    const off = await view(await json("PATCH", "/services/alpha", { active: false }));
    const again = await view(await json("PATCH", "/services/alpha", { active: true }));

    expect(off).toMatchObject({ active: false, activatedAt: first.activatedAt });
    expect(again).toMatchObject({ active: true, activatedAt: first.activatedAt });
  });

  test("after activation a changed pitch is refused with 409 naming pitch, and rules, threshold, priority weight, price notes and active still save", async () => {
    await json("POST", "/services", svc("alpha"));
    await json("PATCH", "/services/alpha", { active: true });

    const refused = await json("PATCH", "/services/alpha", { pitch: "Changed", priceNotes: "x" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "service_frozen", fields: ["pitch"] });
    expect(await stored("alpha")).toMatchObject({ pitch: "pitch", priceNotes: "" });

    const saved = await json("PATCH", "/services/alpha", {
      rules: [MX_GOOGLE],
      llmThreshold: 40,
      priorityWeight: 0.9,
      priceNotes: "From €900",
      active: false,
    });
    expect(saved.status).toBe(200);
    expect(await view(saved)).toMatchObject({
      rules: [MX_GOOGLE],
      llmThreshold: 40,
      priorityWeight: 0.9,
      priceNotes: "From €900",
      active: false,
      pitch: "pitch",
    });
    expect((await json("PATCH", "/services/nope", { pitch: "x" })).status).toBe(404);
  });

  test("a frozen field re-posted with its stored value is accepted and a reordered targetSignals is refused", async () => {
    await json("POST", "/services", svc("alpha", { targetSignals: ["a", "b"], disqualifiers: [] }));
    await json("PATCH", "/services/alpha", { active: true });

    const same = await json("PATCH", "/services/alpha", {
      ...svc("alpha", { targetSignals: ["a", "b"], name: " Service alpha " }),
      slug: undefined,
      priceNotes: "Saved",
    });
    expect(same.status).toBe(200);
    expect((await view(same)).priceNotes).toBe("Saved");

    const reordered = await json("PATCH", "/services/alpha", {
      targetSignals: ["b", "a"],
      disqualifiers: [],
      name: "Other",
    });
    expect(reordered.status).toBe(409);
    expect(await reordered.json()).toEqual({
      error: "service_frozen",
      fields: ["name", "targetSignals"],
    });
    expect((await stored("alpha"))?.targetSignals).toEqual(["a", "b"]);
  });

  test("deleting an activated service is 409 and it stays", async () => {
    await json("POST", "/services", svc("alpha"));
    await json("PATCH", "/services/alpha", { active: true });
    await json("PATCH", "/services/alpha", { active: false });

    const res = await json("DELETE", "/services/alpha");

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "service_activated" });
    expect(await count()).toBe(1);
  });

  test("a text PATCH racing an activation never changes frozen text", async () => {
    for (let round = 0; round < 20; round++) {
      const slug = `race-${round}`;
      await json("POST", "/services", svc(slug, { pitch: "old" }));

      const [text, activation] = await Promise.all([
        json("PATCH", `/services/${slug}`, { pitch: "new" }),
        json("PATCH", `/services/${slug}`, { active: true }),
      ]);

      expect(activation.status).toBe(200);
      const row = await stored(slug);
      expect(row?.activatedAt).not.toBeNull();
      if (text.status === 200) {
        expect((await view(text)).activatedAt).toBeNull();
        expect(row?.pitch).toBe("new");
      } else {
        expect(text.status).toBe(409);
        expect(row?.pitch).toBe("old");
      }
    }
  });

  test("a text PATCH waiting on an uncommitted activation is refused once it commits", async () => {
    await json("POST", "/services", svc("alpha", { pitch: "old" }));
    const gate = await heldTransaction(db, (tx) =>
      tx
        .update(services)
        .set({ active: true, activatedAt: new Date() })
        .where(eq(services.slug, "alpha")),
    );

    try {
      const text = json("PATCH", "/services/alpha", { pitch: "new" });
      await lockWaits(db, 1, text);
      gate.release();
      await gate.done;

      expect((await text).status).toBe(409);
      expect((await stored("alpha"))?.pitch).toBe("old");
    } finally {
      gate.release();
    }
  });

  test("an import racing the creation and activation of a slug it sends keeps that slug's frozen text", async () => {
    const gate = await heldTransaction(db, (tx) =>
      tx.insert(services).values({ ...svc("late", { pitch: "old" }), activatedAt: new Date() }),
    );

    try {
      const importing = json(
        "POST",
        "/services/import",
        bundle([svc("late", { pitch: "new" }), svc("other")], { version: 2 }),
      );
      await lockWaits(db, 1, importing);
      gate.release();
      await gate.done;

      const res = await importing;
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "service_frozen",
        services: [{ slug: "late", fields: ["pitch"] }],
      });
      expect(await stored("late")).toMatchObject({ pitch: "old" });
      expect(await count()).toBe(1);
    } finally {
      gate.release();
    }
  });

  test("two imports creating the same slugs in opposite orders both finish", async () => {
    const gate = await heldTransaction(db, (tx) => tx.insert(services).values(svc("beta")));

    try {
      const first = json(
        "POST",
        "/services/import",
        bundle([svc("alpha"), svc("beta"), svc("gamma")], { version: 2 }),
      );
      await lockWaits(db, 1, first);
      const second = json(
        "POST",
        "/services/import",
        bundle([svc("gamma"), svc("alpha")], { version: 2 }),
      );
      await lockWaits(db, 2, second);
      gate.release();
      await gate.done;

      expect((await first).status).toBe(200);
      expect((await second).status).toBe(200);
      expect(await count()).toBe(3);
    } finally {
      gate.release();
    }
  });

  test("an import that changes a frozen field of an activated slug is refused whole, naming slug and fields, and writes nothing", async () => {
    await json("POST", "/services", svc("alpha"));
    await json("PATCH", "/services/alpha", { active: true });
    await json("POST", "/services", svc("beta"));
    const before = await db.select().from(services);

    const res = await json(
      "POST",
      "/services/import",
      bundle(
        [
          svc("beta", { name: "Beta v2" }),
          svc("alpha", { pitch: "Changed", disqualifiers: ["x"], priceNotes: "fine" }),
          svc("gamma"),
        ],
        { version: 2 },
      ),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "service_frozen",
      services: [{ slug: "alpha", fields: ["pitch", "disqualifiers"] }],
    });
    expect(await db.select().from(services)).toEqual(before);
  });

  test("an import updates a draft freely", async () => {
    await json("POST", "/services", svc("alpha"));

    const res = await json(
      "POST",
      "/services/import",
      bundle([svc("alpha", { name: "Alpha v2", pitch: "New", active: false })], { version: 2 }),
    );

    expect(await res.json()).toEqual({ created: 0, updated: 1 });
    expect(await stored("alpha")).toMatchObject({
      name: "Alpha v2",
      pitch: "New",
      active: false,
      activatedAt: null,
    });
  });

  test("an import activating a draft freezes it", async () => {
    await json("POST", "/services", svc("alpha"));

    await json("POST", "/services/import", bundle([svc("alpha", { active: true })]));

    expect((await stored("alpha"))?.activatedAt).not.toBeNull();
    expect((await json("PATCH", "/services/alpha", { pitch: "Changed" })).status).toBe(409);
  });

  test("an import creates a new slug sent active as activated", async () => {
    const res = await json(
      "POST",
      "/services/import",
      bundle([svc("fresh"), svc("idle", { active: false })]),
    );

    expect(await res.json()).toEqual({ created: 2, updated: 0 });
    expect((await stored("fresh"))?.activatedAt).not.toBeNull();
    expect((await stored("idle"))?.activatedAt).toBeNull();
    const list = (await (await json("GET", "/services")).json()) as View[];
    expect(list.find((s) => s.slug === "fresh")?.activatedAt).toEqual(expect.any(String));
  });
});

describe("service activation fits", () => {
  const MX_SIGNAL = {
    type: "mx_provider" as const,
    step: "dns" as const,
    url: "https://loman.example",
    strength: "medium" as const,
    observedAt: new Date("2026-12-01T08:00:00Z"),
  };

  const stored = async (slug: string) =>
    (await db.select().from(services).where(eq(services.slug, slug)))[0];

  /** A company with a mail-provider signal. */
  async function companyWithMail(domain: string, provider: string) {
    const [co] = await db
      .insert(companies)
      .values({ domain, name: domain })
      .returning({ id: companies.id });
    if (!co) throw new Error("company not created");
    await db
      .insert(signals)
      .values({ ...MX_SIGNAL, companyId: co.id, value: { provider }, key: `mx-${provider}` });
    return co.id;
  }

  /** Runs the rules sweep, then the settled fit sweep; returns how many fit jobs it created. */
  async function settle() {
    await sweepRules(db, new Date());
    return sweepSettledFits(db, new Date());
  }

  const fitJobs = () => db.select().from(jobs).where(eq(jobs.type, "qualify_fit"));

  test("activating a service evaluates companies and the settled sweep queues a fit for each passing prospect at its rule score, with no new enrichment job", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 25 }));
    const loman = await companyWithMail("loman.example", "Google");
    const charley = await companyWithMail("charley.example", "Google");
    await companyWithMail("bernard.example", "Fastmail");
    const howard = await companyWithMail("howard.example", "Google");
    expect(await settle()).toBe(0);
    await db.insert(leadTransitions).values({
      companyId: howard,
      fromStatus: "new",
      toStatus: "contacted",
      actor: "user",
      at: new Date(),
    });
    await db
      .update(leads)
      .set({ status: "contacted", userActedAt: new Date() })
      .where(eq(leads.companyId, howard));

    expect((await json("PATCH", "/services/alpha", { active: true })).status).toBe(200);

    expect(await settle()).toBe(2);
    const alpha = await stored("alpha");
    expect(
      (await fitJobs())
        .map((j) => [j.idempotencyKey, j.priority])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ).toEqual(
      [
        [`fit:${loman}:${alpha?.id}`, 30],
        [`fit:${charley}:${alpha?.id}`, 30],
      ].sort(([a], [b]) => String(a).localeCompare(String(b))),
    );
    expect((await db.select().from(jobs)).map((j) => j.type)).toEqual([
      "qualify_fit",
      "qualify_fit",
    ]);
  });

  test("a fit queued after activation is service_activated, after a re-activation too, and after a threshold edit is rules_changed", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 50 }));
    await json("PATCH", "/services/alpha", { active: true });
    const loman = await companyWithMail("loman.example", "Google");
    await sweepRules(db, new Date());
    await json("PATCH", "/services/alpha", { active: false });
    await sweepRules(db, new Date());
    await json("PATCH", "/services/alpha", { active: true, llmThreshold: 25 });
    const charley = await companyWithMail("charley.example", "Google");
    expect(await settle()).toBe(2);
    const triggers = async () =>
      Object.fromEntries(
        (await fitJobs()).map((j) => [
          (j.payload as QualifyFitPayload).companyId,
          (j.payload as QualifyFitPayload).trigger,
        ]),
      );
    expect(await triggers()).toEqual({ [loman]: "service_activated", [charley]: "first" });
  });

  test("lowering an active service's threshold queues fits as rules_changed", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 50 }));
    await json("PATCH", "/services/alpha", { active: true });
    const loman = await companyWithMail("loman.example", "Google");
    expect(await settle()).toBe(0);

    await json("PATCH", "/services/alpha", { llmThreshold: 25 });

    expect(await settle()).toBe(1);
    expect((await fitJobs()).map((j) => (j.payload as QualifyFitPayload).trigger)).toEqual([
      "rules_changed",
    ]);
    expect((await fitJobs()).map((j) => (j.payload as QualifyFitPayload).companyId)).toEqual([
      loman,
    ]);
  });

  test("re-activating a service queues nothing for leads that kept their fits", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 25 }));
    await json("PATCH", "/services/alpha", { active: true });
    const alpha = await stored("alpha");
    if (!alpha) throw new Error("service missing");
    const loman = await companyWithMail("loman.example", "Google");
    await sweepRules(db, new Date());
    await insertFit(db, {
      companyId: loman,
      serviceId: alpha.id,
      score: 72,
      rationale: [],
      disqualifiers: [],
      citations: [],
      ruleScore: 30,
      model: "qwen3:32b",
      promptVersion: "qualify-v2",
    });
    expect(await sweepSettledFits(db, new Date())).toBe(0);
    const checkedAt = (await db.select().from(leads).where(eq(leads.companyId, loman)))[0]
      ?.fitsCheckedAt;
    expect(checkedAt).not.toBeNull();

    await json("PATCH", "/services/alpha", { active: false });
    await sweepRules(db, new Date());
    await json("PATCH", "/services/alpha", { active: true });

    expect(await settle()).toBe(0);
    expect(await db.select().from(jobs)).toEqual([]);
    expect(
      (await db.select().from(leads).where(eq(leads.companyId, loman)))[0]?.fitsCheckedAt,
    ).toEqual(checkedAt);
  });
});

describe("service locks", () => {
  test("an import running while a company is first evaluated does not deadlock", async () => {
    const created = await db
      .insert(services)
      .values([svc("alpha"), svc("beta")].map((s) => ({ ...s, activatedAt: ACTIVATED_AT })))
      .returning({ id: services.id, slug: services.slug });
    const [low, high] = created.sort((a, b) => a.id.localeCompare(b.id));
    if (!low || !high) throw new Error("services not created");
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning({ id: companies.id });
    if (!loman) throw new Error("company not created");
    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(services).where(eq(services.id, low.id)).for("share"),
    );

    try {
      const importing = importServices(
        db,
        [svc(high.slug, { priceNotes: "High v2" }), svc(low.slug, { priceNotes: "Low v2" })],
        2,
        new Date(),
      );
      await lockWaits(db, 1, importing);
      const evaluating = db.transaction((tx) =>
        evaluateCompany(tx, loman.id, new Date(), "signals"),
      );
      await lockWaits(db, 2, evaluating);
      gate.release();

      expect(await importing).toEqual({ created: 0, updated: 2 });
      await evaluating;
      await gate.done;
      expect(
        await db.select().from(ruleResults).where(eq(ruleResults.companyId, loman.id)),
      ).toHaveLength(2);
      expect((await db.select().from(services)).map((s) => s.priceNotes).sort()).toEqual([
        "High v2",
        "Low v2",
      ]);
    } finally {
      gate.release();
    }
  });
});
