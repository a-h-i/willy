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
  companyIndustries,
  fits,
  industryAnchors,
  jobs,
  leads,
  leadTransitions,
  ruleResults,
  services,
  signalFlags,
  signals,
} from "../src/db/schema";
import { refreshLead } from "../src/leads/refresh";
import type { Actor } from "../src/offer/actor";
import { sweepSettledFits } from "../src/qualify/sweep";
import { requestReevaluation, requestReevaluations } from "../src/reevaluation/mark";
import { evaluateCompany } from "../src/rules/evaluate";
import { sweepRules } from "../src/rules/sweep";
import {
  createServiceCommand,
  editService,
  type ServiceWrite,
  setServiceState,
} from "../src/services/commands";
import { importServices } from "../src/services/repo";
import { STARTER_RULES, seedServices, seedStarterRules } from "../src/services/seed";
import { factsDone } from "./facts-done";
import {
  ACTIVATED_AT,
  drainReevaluations,
  heldTransaction,
  insertFit,
  lockWaits,
  testApp,
} from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let user: { id: string; name: string };
let signIn: Awaited<ReturnType<typeof testApp>>["signIn"];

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

/** The who/via fields of a view last written by `by` through the web. */
const stampedBy = (by: { id: string; name: string }) => ({
  updatedAt: expect.stringMatching(/\.\d{3}Z$/),
  updatedBy: { id: by.id, name: by.name },
  updatedVia: "web",
});

/** PATCHes `body` with the service's current `updatedAt` as `basedOn`. */
async function edit(slug: string, body: Record<string, unknown>) {
  const [row] = await db.select().from(services).where(eq(services.slug, slug));
  const basedOn = (row?.updatedAt ?? new Date(0)).toISOString();
  return json("PATCH", `/services/${slug}`, { ...body, basedOn });
}

const setState = (slug: string, to: "active" | "inactive") =>
  json("POST", `/services/${slug}/state`, { to });

beforeEach(async () => {
  ({ app, db, user, signIn } = await testApp());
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
    expect((await json("POST", "/services", svc("alpha"))).status).toBe(200);
    expect((await json("POST", "/services", svc("alpha", { pitch: "other" }))).status).toBe(409);

    const updated = await edit("alpha", { name: "Renamed" });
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

  describe("service names are unique", () => {
    type Refusal = { error: string; issues: { path: (string | number)[]; message: string }[] };

    test("creating a name another service has, ignoring case and spaces, is refused under name and writes nothing", async () => {
      await json("POST", "/services", svc("phishing", { name: "Phishing simulation" }));

      const res = await json(
        "POST",
        "/services",
        svc("phishing-2", { name: "  phishing SIMULATION " }),
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as Refusal;
      expect(body.error).toBe("invalid_request");
      expect(body.issues).toEqual([
        { path: ["name"], message: expect.stringContaining("choose a new name") },
      ]);
      expect(await count()).toBe(1);
    });

    test("renaming to a name another service has is refused, and keeping its own name is not", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));
      await json("POST", "/services", svc("beta", { name: "Beta" }));

      const taken = await edit("beta", { name: "alpha " });
      const own = await edit("beta", { name: "BETA", pitch: "New pitch" });

      expect(taken.status).toBe(400);
      expect(((await taken.json()) as Refusal).issues[0]?.path).toEqual(["name"]);
      expect(own.status).toBe(200);
      const [row] = await db.select().from(services).where(eq(services.slug, "beta"));
      expect(row).toMatchObject({ name: "BETA", pitch: "New pitch" });
    });

    test("an import refuses a name another service has, or one repeated in the file, under that item's name, and writes nothing", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));

      const existing = await json(
        "POST",
        "/services/import",
        bundle([svc("beta", { name: "ALPHA " })], { version: 2 }),
      );
      const repeated = await json(
        "POST",
        "/services/import",
        bundle([svc("gamma", { name: "Gamma" }), svc("delta", { name: " gamma" })], { version: 2 }),
      );
      const sameSlug = await json(
        "POST",
        "/services/import",
        bundle([svc("alpha", { name: "alpha", pitch: "new" })], { version: 2 }),
      );

      expect(existing.status).toBe(400);
      expect(((await existing.json()) as Refusal).issues.map((i) => i.path)).toEqual([
        ["services", 0, "name"],
      ]);
      expect(repeated.status).toBe(400);
      expect(((await repeated.json()) as Refusal).issues.map((i) => i.path)).toEqual([
        ["services", 1, "name"],
      ]);
      expect(sameSlug.status).toBe(200);
      expect(await count()).toBe(1);
    });

    test("an edit of an activated service to a taken name reports the frozen name, an unknown slug not_found, a stale stamp changed_since", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));
      await json("POST", "/services", svc("beta", { name: "Beta" }));
      await setState("beta", "active");
      const [row] = await db.select().from(services).where(eq(services.slug, "beta"));
      const stamp = (row?.updatedAt ?? new Date(0)).toISOString();

      const frozen = await json("PATCH", "/services/beta", { name: "Alpha", basedOn: stamp });
      const missing = await json("PATCH", "/services/nope", { name: "Alpha", basedOn: stamp });
      const stale = await json("PATCH", "/services/alpha", {
        name: "Beta",
        basedOn: "2020-01-01T00:00:00.000Z",
      });

      expect(frozen.status).toBe(409);
      expect(((await frozen.json()) as { error: string }).error).toBe("service_frozen");
      expect(missing.status).toBe(404);
      expect(stale.status).toBe(409);
      expect(((await stale.json()) as { error: string }).error).toBe("changed_since");
    });

    test("a name another service had before it was renamed is free again", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));
      await edit("alpha", { name: "Alpha two" });

      const res = await json("POST", "/services", svc("beta", { name: "Alpha" }));

      expect(res.status).toBe(201);
    });
  });

  describe("PATCH /services/{slug}", () => {
    const STORED_BAD = { targetSignals: ["x".repeat(300), "dup", "dup"] };

    test("changes only the fields it sends", async () => {
      await json("POST", "/services", svc("alpha", { pitch: "keep me" }));

      const res = await edit("alpha", { name: "Renamed" });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ...svc("alpha", { name: "Renamed", pitch: "keep me", active: false }),
        activatedAt: null,
        ...stampedBy(user),
        profiles: [],
      });
    });

    test("fields it leaves out keep their stored values, including rules and threshold", async () => {
      await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 40 }));

      const res = await edit("alpha", { name: "Renamed" });

      expect(await res.json()).toEqual({
        ...svc("alpha", { name: "Renamed", rules: [MX_GOOGLE], llmThreshold: 40, active: false }),
        activatedAt: null,
        ...stampedBy(user),
        profiles: [],
      });
    });

    test("a service with stored tags that break the tag rules can still be toggled and have its rules saved", async () => {
      await json("POST", "/services", svc("alpha"));
      await db.update(services).set(STORED_BAD).where(eq(services.slug, "alpha"));

      const toggled = await setState("alpha", "inactive");
      const ruled = await edit("alpha", {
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

      expect((await edit("alpha", { targetSignals: ["a", "a"] })).status).toBe(400);
      const bad = await edit("alpha", {
        rules: [{ ...MX_GOOGLE, label: "" }],
      });
      expect(bad.status).toBe(400);
      expect((await edit("alpha", { slug: "beta" })).status).toBe(400);
      expect((await setState("nope", "inactive")).status).toBe(404);
    });

    test("stamps rulesUpdatedAt only when rules, threshold or active change", async () => {
      await json("POST", "/services", svc("alpha"));
      const LONG_AGO = new Date("2020-01-01T00:00:00Z");
      const stamp = async () =>
        (await db.select().from(services).where(eq(services.slug, "alpha")))[0]?.rulesUpdatedAt;
      await setState("alpha", "active");
      await db.update(services).set({ rulesUpdatedAt: LONG_AGO });

      await edit("alpha", {
        name: "Service alpha",
        llmThreshold: 25,
      });
      expect(await stamp()).toEqual(LONG_AGO);
      await setState("alpha", "inactive");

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

    ({ app, db, user } = await testApp());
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
    const patched = await edit("beta", { rules: bad.rules });
    expect(patched.status).toBe(400);
    const patchErr = (await patched.json()) as { error: string; issues: { path: unknown[] }[] };
    expect(patchErr.error).toBe("invalid_rule");
    expect(patchErr.issues[0]?.path).toEqual(["rules", 0, "filter"]);
    const imported = await json("POST", "/services/import", bundle([bad], { version: 2 }));
    expect(imported.status).toBe(400);
    expect(((await imported.json()) as { error: string }).error).toBe("invalid_rule");
    expect(await count()).toBe(1);
  });

  test("a rule whose matches() pattern does not compile is refused as invalid_rule on create and patch", async () => {
    type Refusal = { error: string; issues: { path: (string | number)[]; message: string }[] };
    const withFilter = (filter: string) => [{ ...MX_GOOGLE, filter }];

    const created = await json(
      "POST",
      "/services",
      svc("alpha", { rules: withFilter('s.value.title.matches("(?i)devops")') }),
    );
    expect(created.status).toBe(400);
    const createErr = (await created.json()) as Refusal;
    expect(createErr.error).toBe("invalid_rule");
    expect(createErr.issues[0]?.path).toEqual(["rules", 0, "filter"]);
    expect(createErr.issues[0]?.message).toContain("lowerAscii()");

    await json("POST", "/services", svc("beta"));
    const patched = await edit("beta", { rules: withFilter('s.value.title.matches("(devops")') });
    expect(patched.status).toBe(400);
    const patchErr = (await patched.json()) as Refusal;
    expect(patchErr.error).toBe("invalid_rule");
    expect(patchErr.issues[0]?.path).toEqual(["rules", 0, "filter"]);
    expect(patchErr.issues[0]?.message.startsWith("matches() pattern does not compile")).toBe(true);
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
    await setState("alpha", "active");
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
      expect(row.updatedAt.getTime()).toBeGreaterThan(old.updatedAt.getTime());
    }
    expect(by(after, "own-your-stack")?.updatedAt).toEqual(by(before, "own-your-stack")?.updatedAt);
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
    const jobPost = (keywords: string[], title = "Engineer"): EvalSignal => ({
      ...base,
      key: `job_post:${title}:${keywords.join("-")}`,
      type: "job_post",
      step: "jobs",
      value: { board: "lever", title, keywords },
    });

    const evaluate = (slug: string, signals: EvalSignal[], facts: CompanyFacts) => {
      const starter = STARTER_RULES[slug];
      if (!starter) throw new Error(`no starter rules for ${slug}`);
      return evaluateRules(starter.rules, starter.llmThreshold, signals, facts, {}, new Date(at));
    };

    test("a fixture company with a SOC 2 job post and a trust page passes data-sovereignty", () => {
      const result = evaluate(
        "data-sovereignty",
        [trustPage, jobPost(["SOC 2"], "Compliance Lead")],
        {
          teamSize: 12,
        },
      );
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

  test("an unactivated service is fully editable and can be deleted; after a rules sweep ran over companies with signals it had no rule result or fit, and none exists after the delete", async () => {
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

    const edited = await edit("alpha", {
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
    expect(await sweepRules(db, new Date())).toBe(0);
    expect(await db.select().from(ruleResults)).toHaveLength(0);
    expect(await db.select().from(fits)).toHaveLength(0);

    expect((await json("DELETE", "/services/alpha")).status).toBe(204);
    expect(await count()).toBe(0);
    expect(await db.select().from(ruleResults)).toHaveLength(0);
    expect(await db.select().from(fits)).toHaveLength(0);
  });

  test("activating sets activatedAt once and deactivating keeps it", async () => {
    await json("POST", "/services", svc("alpha"));

    const first = await view(await setState("alpha", "active"));
    expect(first.active).toBe(true);
    expect(first.activatedAt).not.toBeNull();
    const off = await view(await setState("alpha", "inactive"));
    const again = await view(await setState("alpha", "active"));

    expect(off).toMatchObject({ active: false, activatedAt: first.activatedAt });
    expect(again).toMatchObject({ active: true, activatedAt: first.activatedAt });
  });

  test("after activation a changed pitch is refused with 409 naming pitch, and rules, threshold, priority weight, price notes and active still save", async () => {
    await json("POST", "/services", svc("alpha"));
    await setState("alpha", "active");

    const refused = await edit("alpha", { pitch: "Changed", priceNotes: "x" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "service_frozen", fields: ["pitch"] });
    expect(await stored("alpha")).toMatchObject({ pitch: "pitch", priceNotes: "" });

    const saved = await edit("alpha", {
      rules: [MX_GOOGLE],
      llmThreshold: 40,
      priorityWeight: 0.9,
      priceNotes: "From €900",
    });
    expect(saved.status).toBe(200);
    expect((await setState("alpha", "inactive")).status).toBe(200);
    expect(await view(saved)).toMatchObject({
      rules: [MX_GOOGLE],
      llmThreshold: 40,
      priorityWeight: 0.9,
      priceNotes: "From €900",
      pitch: "pitch",
    });
    expect(await stored("alpha")).toMatchObject({ active: false });
    expect((await edit("nope", { pitch: "x" })).status).toBe(404);
  });

  test("a frozen field re-posted with its stored value is accepted and a reordered targetSignals is refused", async () => {
    await json("POST", "/services", svc("alpha", { targetSignals: ["a", "b"], disqualifiers: [] }));
    await setState("alpha", "active");

    const same = await edit("alpha", {
      ...svc("alpha", { targetSignals: ["a", "b"], name: " Service alpha " }),
      slug: undefined,
      active: undefined,
      priceNotes: "Saved",
    });
    expect(same.status).toBe(200);
    expect((await view(same)).priceNotes).toBe("Saved");

    const reordered = await edit("alpha", {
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
    await setState("alpha", "active");
    await setState("alpha", "inactive");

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
        edit(slug, { pitch: "new" }),
        setState(slug, "active"),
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
      const text = edit("alpha", { pitch: "new" });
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
    await setState("alpha", "active");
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

  test("an import updates an unactivated service freely", async () => {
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

  test("an import activating an unactivated service freezes it", async () => {
    await json("POST", "/services", svc("alpha"));

    await json("POST", "/services/import", bundle([svc("alpha", { active: true })]));

    expect((await stored("alpha"))?.activatedAt).not.toBeNull();
    expect((await edit("alpha", { pitch: "Changed" })).status).toBe(409);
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
    await factsDone(db, co.id, MX_SIGNAL.observedAt);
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

    expect((await setState("alpha", "active")).status).toBe(200);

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

  test("saving a rank rule on an active service re-ranks its leads on the next rules sweep", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 5 }));
    await setState("alpha", "active");
    const loman = await companyWithMail("loman.example", "Google");
    await sweepRules(db, new Date());
    const alpha = await stored("alpha");
    await insertFit(db, {
      companyId: loman,
      serviceId: alpha?.id as string,
      score: 80,
      rationale: [{ text: "Uses Google mail", citationKeys: [] }],
    });
    await db.transaction((tx) => refreshLead(tx, loman, new Date()));
    const score = async () =>
      (await db.select().from(leads).where(eq(leads.companyId, loman)))[0]?.score;
    const before = await score();
    expect(before).not.toBeNull();

    const slow: Rule = { ...MX_GOOGLE, id: "slow", label: "Slow buyer", effect: { rank: 0.5 } };
    expect((await edit("alpha", { rules: [MX_GOOGLE, slow] })).status).toBe(200);
    await sweepRules(db, new Date(Date.now() + 60_000));

    expect(await score()).toBe(Math.round((before as number) * 0.5 * 10) / 10);
  });

  test("activating through the state route stamps activatedAt and the rules sweep queues fits", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 25 }));
    await companyWithMail("loman.example", "Google");
    expect(await settle()).toBe(0);
    await db.update(services).set({ rulesUpdatedAt: new Date("2020-01-01T00:00:00Z") });

    const res = await setState("alpha", "active");

    expect(res.status).toBe(200);
    const view = (await res.json()) as { active: boolean; activatedAt: string | null };
    expect(view.active).toBe(true);
    expect(view.activatedAt).toEqual(expect.any(String));
    expect(await settle()).toBe(1);
  });

  test("a fit queued after activation is service_activated, after a re-activation too, and after a threshold edit is rules_changed", async () => {
    await json("POST", "/services", svc("alpha", { rules: [MX_GOOGLE], llmThreshold: 50 }));
    await setState("alpha", "active");
    const loman = await companyWithMail("loman.example", "Google");
    await sweepRules(db, new Date());
    await setState("alpha", "inactive");
    await sweepRules(db, new Date());
    await setState("alpha", "active");
    await edit("alpha", { llmThreshold: 25 });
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
    await setState("alpha", "active");
    const loman = await companyWithMail("loman.example", "Google");
    expect(await settle()).toBe(0);

    await edit("alpha", { llmThreshold: 25 });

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
    await setState("alpha", "active");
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

    await setState("alpha", "inactive");
    await sweepRules(db, new Date());
    await setState("alpha", "active");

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
        { userId: user.id, via: "web" },
        new Date(),
      );
      await lockWaits(db, 1, importing);
      const evaluating = db.transaction((tx) => evaluateCompany(tx, loman.id, new Date()));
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

describe("offer edits", () => {
  const T0 = new Date("2026-12-03T09:00:00.000Z");
  const T1 = new Date("2026-12-03T10:00:00.123Z");
  const T2 = new Date("2026-12-03T11:00:00.456Z");
  const web = (): Actor => ({ userId: user.id, via: "web" });
  const { slug: _, active: __, ...ALPHA } = svc("alpha");
  const create = (actor = web(), now = T0) =>
    createServiceCommand(db, { slug: "alpha", ...ALPHA }, actor, now);
  const stored = async () =>
    (await db.select().from(services).where(eq(services.slug, "alpha")))[0];

  /** The service a write answered with; fails the test on a refusal. */
  function serviceOf(out: ServiceWrite) {
    if (!("ok" in out)) throw new Error(`refused: ${out.error}`);
    return out.service;
  }

  /** A second team member writing through their own agent. */
  async function agent() {
    const other = await signIn("Biff Loman", "biff@loman.example");
    return { user: other.user, actor: { userId: other.user.id, via: "claude-desktop" } };
  }

  test("an edit with the current updatedAt saves and returns a new updatedAt with millisecond precision", async () => {
    await json("POST", "/services", svc("alpha"));
    await db.update(services).set({ updatedAt: T0 });

    const res = await json("PATCH", "/services/alpha", {
      pitch: "New pitch",
      basedOn: T0.toISOString(),
    });

    expect(res.status).toBe(200);
    const view = (await res.json()) as { pitch: string; updatedAt: string };
    expect(view.pitch).toBe("New pitch");
    expect(view.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(view.updatedAt).not.toBe(T0.toISOString());
    expect((await stored())?.updatedAt.toISOString()).toBe(view.updatedAt);
  });

  test("an edit based on an older stamp is changed_since naming who, when and via", async () => {
    await create();
    const biff = await agent();
    serviceOf(
      await editService(db, "alpha", { pitch: "Biff's" }, T0.toISOString(), biff.actor, T1),
    );

    const res = await json("PATCH", "/services/alpha", {
      pitch: "Linda's",
      basedOn: T0.toISOString(),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "changed_since",
      by: { id: biff.user.id, name: "Biff Loman" },
      at: T1.toISOString(),
      via: "claude-desktop",
    });
    expect((await stored())?.pitch).toBe("Biff's");
  });

  test("an edit based on a stamp a state change moved is changed_since", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));

    const out = await editService(db, "alpha", { llmThreshold: 40 }, T0.toISOString(), web(), T2);

    expect(out).toEqual({
      error: "changed_since",
      by: { id: user.id, name: user.name },
      at: T1.toISOString(),
      via: "web",
    });
    expect((await stored())?.llmThreshold).toBe(25);
  });

  test("re-sending the stored values with an old basedOn is unchanged", async () => {
    await create();
    serviceOf(await editService(db, "alpha", { pitch: "New" }, T0.toISOString(), web(), T1));

    const out = await editService(db, "alpha", { pitch: "New" }, T0.toISOString(), web(), T2);

    expect(out).toMatchObject({ ok: true, unchanged: true, rescoring: false });
    expect(serviceOf(out).updatedAt).toBe(T1.toISOString());
  });

  test("saving the stored values with the current basedOn is unchanged and keeps updatedAt", async () => {
    await create();

    const out = await editService(
      db,
      "alpha",
      {
        name: ALPHA.name,
        pitch: ALPHA.pitch,
        targetSignals: ALPHA.targetSignals,
        priorityWeight: 0.5,
      },
      T0.toISOString(),
      web(),
      T1,
    );

    expect(out).toMatchObject({ ok: true, unchanged: true });
    expect(serviceOf(out).updatedAt).toBe(T0.toISOString());
    expect((await stored())?.updatedAt).toEqual(T0);
  });

  test("a frozen field change on an activated service with the current stamp is service_frozen", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));

    const out = await editService(
      db,
      "alpha",
      { pitch: "Changed", priceNotes: "x" },
      T1.toISOString(),
      web(),
      T2,
    );

    expect(out).toEqual({ error: "service_frozen", fields: ["pitch"] });
    expect(await stored()).toMatchObject({ pitch: "pitch", priceNotes: "" });
  });

  test("a row from before 7a reports changed_since with by null", async () => {
    await create();
    await db
      .update(services)
      .set({ updatedAt: T1, updatedBy: null, updatedVia: null })
      .where(eq(services.slug, "alpha"));

    const out = await editService(db, "alpha", { pitch: "New" }, T0.toISOString(), web(), T2);

    expect(out).toEqual({ error: "changed_since", by: null, at: T1.toISOString(), via: null });
  });

  test("activating twice answers unchanged the second time", async () => {
    await create();

    const first = await setServiceState(db, "alpha", "active", web(), T1);
    const second = await setServiceState(db, "alpha", "active", web(), T2);

    expect(first).toMatchObject({ ok: true, unchanged: false, rescoring: true });
    expect(second).toMatchObject({ ok: true, unchanged: true, rescoring: false });
    expect(await stored()).toMatchObject({ activatedAt: T1, updatedAt: T1 });
  });

  test("deleting a missing slug through the command is ok and unchanged", async () => {
    expect(await setServiceState(db, "nope", "deleted", web(), T1)).toEqual({
      ok: true,
      unchanged: true,
      name: null,
      state: "deleted",
      service: null,
      rescoring: false,
    });
    expect((await json("DELETE", "/services/nope")).status).toBe(404);
  });

  test("creating a slug that exists with the same fields is unchanged, with other fields slug_taken", async () => {
    serviceOf(await create());

    const again = await create(web(), T1);
    const other = await createServiceCommand(
      db,
      { slug: "alpha", ...ALPHA, pitch: "Other" },
      web(),
      T1,
    );

    expect(again).toMatchObject({ ok: true, unchanged: true, rescoring: false });
    expect(serviceOf(again).updatedAt).toBe(T0.toISOString());
    expect(other).toEqual({ error: "slug_taken" });
    expect(await count()).toBe(1);
  });

  test("a rules edit reports rescoring and a pitch edit on an unactivated service does not", async () => {
    await create();

    const pitch = await editService(db, "alpha", { pitch: "New" }, T0.toISOString(), web(), T1);
    const rules = await editService(
      db,
      "alpha",
      { rules: [MX_GOOGLE] },
      T1.toISOString(),
      web(),
      T2,
    );

    expect(pitch).toMatchObject({ ok: true, unchanged: false, rescoring: false });
    expect(rules).toMatchObject({ ok: true, unchanged: false, rescoring: true });
  });

  test("every write records updated_by and updated_via", async () => {
    const biff = await agent();
    const who = async () => {
      const row = await stored();
      return { by: row?.updatedBy, via: row?.updatedVia };
    };

    serviceOf(await create(biff.actor));
    expect(await who()).toEqual({ by: biff.user.id, via: "claude-desktop" });

    await edit("alpha", { pitch: "Web" });
    expect(await who()).toEqual({ by: user.id, via: "web" });

    serviceOf(await setServiceState(db, "alpha", "active", biff.actor, T1));
    expect(await who()).toEqual({ by: biff.user.id, via: "claude-desktop" });

    await setState("alpha", "inactive");
    expect(await who()).toEqual({ by: user.id, via: "web" });

    await importServices(db, [svc("alpha", { priceNotes: "x", pitch: "Web" })], 2, biff.actor, T2);
    expect(await who()).toEqual({ by: biff.user.id, via: "claude-desktop" });

    await json(
      "POST",
      "/services/import",
      bundle([svc("alpha", { priceNotes: "y", pitch: "Web" })], { version: 2 }),
    );
    expect(await who()).toEqual({ by: user.id, via: "web" });
    const [listed] = (await (await json("GET", "/services")).json()) as {
      updatedBy: unknown;
      updatedVia: unknown;
    }[];
    expect(listed).toMatchObject({
      updatedBy: { id: user.id, name: user.name },
      updatedVia: "web",
    });
  });

  test("two edits from one basedOn at once: one saves, the other is changed_since", async () => {
    await create();

    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(services).where(eq(services.slug, "alpha")).for("update"),
    );
    let outcomes: ServiceWrite[];
    try {
      const both = Promise.all([
        editService(db, "alpha", { pitch: "Linda's" }, T0.toISOString(), web(), T1),
        editService(db, "alpha", { pitch: "Biff's" }, T0.toISOString(), web(), T2),
      ]);
      await lockWaits(db, 2, both);
      gate.release();
      await gate.done;
      outcomes = await both;
    } finally {
      gate.release();
    }

    const saved = outcomes.filter((o) => "ok" in o);
    const refused = outcomes.filter((o) => "error" in o);
    expect(saved).toHaveLength(1);
    expect(refused).toMatchObject([{ error: "changed_since" }]);
    expect((await stored())?.pitch).toBe(serviceOf(saved[0] as ServiceWrite).pitch);
  });

  test("an activated service saves a price change sent with its frozen fields unchanged", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));

    const out = await editService(
      db,
      "alpha",
      { name: ALPHA.name, pitch: ALPHA.pitch, priceNotes: "From 2k" },
      T1.toISOString(),
      web(),
      T2,
    );

    expect(out).toMatchObject({ ok: true, unchanged: false, service: { priceNotes: "From 2k" } });
  });

  test("a pitch edit at the clock of an earlier rules change does not report rescoring", async () => {
    await create();
    serviceOf(await editService(db, "alpha", { rules: [MX_GOOGLE] }, T0.toISOString(), web(), T1));

    const out = await editService(db, "alpha", { pitch: "New" }, T1.toISOString(), web(), T1);

    expect(out).toMatchObject({ ok: true, unchanged: false, rescoring: false });
  });

  test("an identical re-import keeps each service's stamp", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));
    const biff = await agent();

    await importServices(db, [svc("alpha")], 2, biff.actor, T2);

    expect(await stored()).toMatchObject({ updatedAt: T1, updatedBy: user.id, updatedVia: "web" });
    await importServices(db, [svc("alpha", { priceNotes: "x" })], 2, biff.actor, T2);
    expect(await stored()).toMatchObject({ updatedAt: T2, updatedBy: biff.user.id });
  });

  test("PATCH without basedOn is 400", async () => {
    await create();

    const res = await json("PATCH", "/services/alpha", { pitch: "New" });

    expect(res.status).toBe(400);
    expect((await stored())?.pitch).toBe("pitch");
  });

  test("an exported bundle carries only service fields and imports unchanged", async () => {
    await create();
    await setState("alpha", "active");
    const before = await stored();

    const exported = (await (await json("GET", "/services/export")).json()) as ServicesBundle;
    expect(Object.keys(exported.services[0] ?? {}).sort()).toEqual(
      Object.keys(svc("alpha")).sort(),
    );
    const res = await json("POST", "/services/import", exported);

    expect(await res.json()).toEqual({ created: 0, updated: 1 });
    const { updatedAt: _a, ...after } = (await stored()) ?? {};
    const { updatedAt: _b, ...kept } = before ?? {};
    expect(after).toEqual(kept);
  });
});

describe("industry rules", () => {
  const AT = new Date("2026-12-03T10:00:00.000Z");
  const industryRule = (key: string, id = "industry"): Rule => ({
    id,
    label: `In ${key}`,
    kind: "fact",
    expr: `"${key}" in company.industries`,
    effect: { points: 30 },
  });

  async function anchor(key: string, archivedAt: Date | null = null) {
    const [row] = await db
      .insert(industryAnchors)
      .values({
        key,
        label: key,
        description: `${key} companies`,
        createdAt: AT,
        updatedAt: AT,
        archivedAt,
      })
      .returning();
    if (!row) throw new Error("anchor not created");
    return row;
  }

  type Refusal = { error: string; issues: { path: (string | number)[]; message: string }[] };

  test("a rule save naming an unknown key is rejected at the rule's path", async () => {
    await anchor("health-and-care");
    const rules = [industryRule("health-and-care", "health"), industryRule("mining", "mining")];
    const issue = { path: ["rules", 1, "expr"], message: 'unknown industry "mining"' };

    const created = await json("POST", "/services", svc("alpha", { rules }));
    expect(created.status).toBe(400);
    expect(await created.json()).toEqual({ error: "invalid_rule", issues: [issue] });

    expect((await json("POST", "/services", svc("beta"))).status).toBe(201);
    const patched = await edit("beta", { rules });
    expect(patched.status).toBe(400);
    expect(await patched.json()).toEqual({ error: "invalid_rule", issues: [issue] });

    const imported = await json(
      "POST",
      "/services/import",
      bundle([svc("gamma", { rules })], { version: 2 }),
    );
    expect(imported.status).toBe(400);
    expect(await imported.json()).toEqual({
      error: "invalid_rule",
      issues: [{ ...issue, path: ["services", 0, "rules", 1, "expr"] }],
    });
    expect(await count()).toBe(1);

    const saved = await edit("beta", { rules: [industryRule("health-and-care")] });
    expect(saved.status).toBe(200);
  });

  test("a typo'd key in either list form is rejected on save", async () => {
    await anchor("health-and-care");
    await anchor("mining");
    const listRule = (id: string, expr: string): Rule => ({
      id,
      label: id,
      kind: "fact",
      expr,
      effect: { points: 10 },
    });

    const res = await json(
      "POST",
      "/services",
      svc("alpha", {
        rules: [
          listRule("inside", 'company.industries.exists(x, x in ["health-and-care", "minning"])'),
          listRule("outside", '["helth-and-care", "mining"].exists(k, k in company.industries)'),
        ],
      }),
    );

    expect(res.status).toBe(400);
    expect(((await res.json()) as Refusal).issues).toEqual([
      { path: ["rules", 0, "expr"], message: 'unknown industry "minning"' },
      { path: ["rules", 1, "expr"], message: 'unknown industry "helth-and-care"' },
    ]);
  });

  test("a v2 import waiting on an archive is refused once the archive commits", async () => {
    const mining = await anchor("mining");
    const archive = await heldTransaction(db, (tx) =>
      tx.update(industryAnchors).set({ archivedAt: AT }).where(eq(industryAnchors.id, mining.id)),
    );

    try {
      const imported = json(
        "POST",
        "/services/import",
        bundle([svc("alpha", { rules: [industryRule("mining")] })], { version: 2 }),
      );
      await lockWaits(db, 1, imported);
      archive.release();
      await archive.done;

      const res = await imported;
      expect(res.status).toBe(400);
      expect(((await res.json()) as Refusal).issues[0]?.message).toBe('unknown industry "mining"');
      expect(await count()).toBe(0);
    } finally {
      archive.release();
    }
  });

  test("an archive waiting on a v2 import is refused once the import commits", async () => {
    const mining = await anchor("mining");
    const imported = await heldTransaction(db, (tx) =>
      importServices(
        tx as unknown as Db,
        [svc("alpha", { rules: [industryRule("mining")] })],
        2,
        { userId: user.id, via: "web" },
        AT,
      ),
    );

    try {
      const archive = Promise.resolve(json("POST", `/industries/${mining.id}/archive`));
      await lockWaits(db, 1, archive);
      imported.release();
      await imported.done;

      const res = await archive;
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "anchor_in_use",
        rules: [{ service: "Service alpha", rule: "In mining" }],
      });
    } finally {
      imported.release();
    }
  });

  test("naming an archived key is rejected", async () => {
    await anchor("mining", AT);
    await json("POST", "/services", svc("alpha"));

    const res = await edit("alpha", { rules: [industryRule("mining")] });

    expect(res.status).toBe(400);
    expect(((await res.json()) as Refusal).issues).toEqual([
      { path: ["rules", 0, "expr"], message: 'unknown industry "mining"' },
    ]);
  });

  test("an absent rule over tenders is rejected", async () => {
    const rule: Rule = {
      id: "no-tender",
      label: "No tender",
      kind: "signal",
      filter: 's.type == "tender"',
      test: { op: "missing", steps: ["tenders"] },
      effect: { points: 10 },
    };

    const res = await json("POST", "/services", svc("alpha", { rules: [rule] }));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "invalid_rule",
      issues: [
        {
          path: ["rules", 0, "test", "steps"],
          message: "tenders are never checked for a company without one; use exists",
        },
      ],
    });
  });

  test("a rule save waiting on an archive is refused once the archive commits", async () => {
    const mining = await anchor("mining");
    await json("POST", "/services", svc("alpha"));
    const archive = await heldTransaction(db, (tx) =>
      tx.update(industryAnchors).set({ archivedAt: AT }).where(eq(industryAnchors.id, mining.id)),
    );

    try {
      const save = edit("alpha", { rules: [industryRule("mining")] });
      await lockWaits(db, 1, save);
      archive.release();
      await archive.done;

      const res = await save;
      expect(res.status).toBe(400);
      expect(((await res.json()) as Refusal).issues[0]?.message).toBe('unknown industry "mining"');
      const [row] = await db.select().from(services).where(eq(services.slug, "alpha"));
      expect(row?.rules).toEqual([]);
    } finally {
      archive.release();
    }
  });

  test("a rule save goes on while a pass holds every anchor and while an archive's re-match holds another anchor and a mark", async () => {
    await anchor("health-and-care");
    const mining = await anchor("mining");
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    if (!loman) throw new Error("no company");
    await json("POST", "/services", svc("alpha"));

    const pass = await heldTransaction(db, (tx) =>
      tx.select().from(industryAnchors).orderBy(industryAnchors.id).for("share"),
    );
    try {
      expect((await edit("alpha", { rules: [industryRule("health-and-care")] })).status).toBe(200);
    } finally {
      pass.release();
      await pass.done;
    }

    const archive = await heldTransaction(db, async (tx) => {
      await tx
        .update(industryAnchors)
        .set({ archivedAt: AT })
        .where(eq(industryAnchors.id, mining.id));
      await requestReevaluations(tx, [loman.id], AT, { holdFits: true });
    });
    try {
      const res = await json(
        "POST",
        "/services",
        svc("beta", { rules: [industryRule("health-and-care")] }),
      );
      expect(res.status).toBe(201);
    } finally {
      archive.release();
      await archive.done;
    }
  });

  test("a pass goes on while a rule save holds the anchors it names and its service row", async () => {
    const health = await anchor("health-and-care");
    await json("POST", "/services", svc("alpha", { rules: [industryRule("health-and-care")] }));
    await setState("alpha", "active");
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    if (!loman) throw new Error("no company");
    await db
      .insert(companyIndustries)
      .values({ companyId: loman.id, anchorId: health.id, score: 0.5 });
    await db.transaction((tx) => requestReevaluation(tx, loman.id, AT));

    const save = await heldTransaction(db, async (tx) => {
      await tx.select().from(industryAnchors).where(eq(industryAnchors.id, health.id)).for("share");
      await tx
        .update(services)
        .set({ rules: [industryRule("health-and-care"), MX_GOOGLE] })
        .where(eq(services.slug, "alpha"));
    });
    try {
      expect(await drainReevaluations(db, AT)).toBe(1);
      const [result] = await db
        .select()
        .from(ruleResults)
        .where(eq(ruleResults.companyId, loman.id));
      expect(result).toMatchObject({ score: 30, passed: true });
    } finally {
      save.release();
      await save.done;
    }
  });

  test("preview evaluates an industry rule on the company's live tags", async () => {
    const health = await anchor("health-and-care");
    await json("POST", "/services", svc("alpha"));
    const [loman] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman" })
      .returning();
    if (!loman) throw new Error("no company");
    await db
      .insert(companyIndustries)
      .values({ companyId: loman.id, anchorId: health.id, score: 0.5 });

    const res = await json("POST", "/services/alpha/rules/preview", {
      rules: [industryRule("health-and-care")],
      llmThreshold: 5,
      companyId: loman.id,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ score: 30, passed: true });

    const unknown = await json("POST", "/services/alpha/rules/preview", {
      rules: [industryRule("mining")],
      llmThreshold: 5,
      companyId: loman.id,
    });
    expect(unknown.status).toBe(400);
  });
});
