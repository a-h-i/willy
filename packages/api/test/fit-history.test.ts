import { beforeEach, describe, expect, test } from "bun:test";
import {
  type FitHistoryPage,
  FitSnapshotSchema,
  type LeadDetail,
  type Rule,
  type RuleResultCopy,
  type Signal,
  signalKey,
} from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  type CitationSnapshot,
  companies,
  companyIndustries,
  fits,
  leadTransitions,
  services,
  signalFirstSeen,
  signals,
} from "../src/db/schema";
import { updateAnchor } from "../src/industry/anchors";
import { setFlag } from "../src/leads/actions";
import { contactedFits, fitHistory } from "../src/leads/fit-history";
import { refreshLead } from "../src/leads/refresh";
import { buildDossier } from "../src/qualify/dossier";
import { evaluateCompany } from "../src/rules/evaluate";
import { ACTIVATED, insertFit, testApp } from "./helpers";
import { tagCompany } from "./industry-fixtures";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const T0 = new Date("2026-12-01T10:00:00Z");
const HOUR = 3_600_000;
const at = (hours: number) => new Date(T0.getTime() + hours * HOUR);
let app: App;
let db: Db;

const get = async <T>(path: string) => (await app.request(path)).json() as Promise<T>;

const MX_GOOGLE: Rule = {
  id: "mx-google",
  label: "Uses Google mail",
  kind: "signal",
  filter: 's.type == "mx_provider" && s.value.provider == "Google"',
  test: { op: "exists" },
  effect: { points: 30 },
};
const MX: Signal = {
  step: "dns",
  type: "mx_provider",
  value: { provider: "Google" },
  url: "https://loman.example",
  strength: "medium",
  evidence: "MX 1 aspmx.l.google.example",
  observedAt: T0.toISOString(),
};
const TECH: Signal = {
  step: "http",
  type: "tech",
  value: { name: "Rails" },
  url: "https://loman.example",
  strength: "weak",
  observedAt: T0.toISOString(),
};
const MX_KEY = signalKey(MX);
const TECH_KEY = signalKey(TECH);

const citation = (s: Signal): CitationSnapshot =>
  ({
    source: "signal",
    key: signalKey(s),
    type: s.type,
    step: s.step,
    strength: s.strength,
    value: s.value,
    url: s.url,
    ...(s.evidence ? { evidence: s.evidence } : {}),
    observedAt: s.observedAt,
    firstSeenAt: s.observedAt,
  }) as CitationSnapshot;

async function service(slug: string, rules: Rule[] = [MX_GOOGLE]) {
  const [row] = await db
    .insert(services)
    .values({
      slug,
      name: `Service ${slug}`,
      pitch: "pitch",
      priorityWeight: 1,
      ...ACTIVATED,
      rules,
      llmThreshold: 25,
    })
    .returning({ id: services.id });
  return row?.id as string;
}

async function company(domain = "loman.example", list: Signal[] = [MX, TECH]) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(signals).values(
    list.map((s) => ({
      companyId: row.id,
      step: s.step,
      type: s.type,
      value: s.value,
      url: s.url,
      strength: s.strength,
      evidence: s.evidence ?? null,
      observedAt: new Date(s.observedAt),
      key: signalKey(s),
    })),
  );
  await db
    .insert(signalFirstSeen)
    .values(list.map((s) => ({ companyId: row.id, key: signalKey(s), firstSeenAt: T0 })));
  await db.transaction((tx) => evaluateCompany(tx, row.id, T0));
  return row;
}

type Over = Partial<Omit<typeof fits.$inferInsert, "snapshot">>;

/** A fit citing the Google mail signal, made at `when`; later fits supersede the earlier one. */
async function fit(
  companyId: string,
  serviceId: string,
  when: Date,
  over: Over = {},
  snapshot: Parameters<typeof insertFit>[2] = {},
) {
  await db.update(fits).set({ supersededAt: when }).where(eq(fits.companyId, companyId));
  const row = await insertFit(
    db,
    {
      companyId,
      serviceId,
      score: 80,
      rationale: [{ text: "Runs on Google mail", citationKeys: [MX_KEY] }],
      citations: [citation(MX)],
      ruleScore: 30,
      createdAt: when,
      ...over,
    },
    snapshot,
  );
  await db.transaction((tx) => refreshLead(tx, companyId, when));
  return row;
}

const RULE_RESULT: RuleResultCopy = {
  score: 30,
  passed: true,
  disqualified: false,
  matches: [
    {
      ruleId: "mx-google",
      label: "Uses Google mail",
      points: 30,
      disqualify: false,
      signalKeys: [MX_KEY],
      checked: [],
    },
  ],
  misses: [
    {
      ruleId: "rails",
      label: "Runs Rails",
      points: 10,
      disqualify: false,
      reason: { kind: "short", needed: 2, signalKeys: [MX_KEY, "tech:ghost"] },
    },
  ],
};

async function contact(companyId: string, when: Date, over: { reset?: boolean } = {}) {
  await db.insert(leadTransitions).values({
    companyId,
    toStatus: "contacted",
    actor: "user",
    at: when,
    ...over,
  });
}

const history = async (companyId: string, slug: string, query = "") =>
  get<FitHistoryPage>(`/leads/${companyId}/fits/${slug}${query}`);

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => T0 }));
});

describe("fit history", () => {
  test("the history lists a service's fits newest first with the total", async () => {
    const svc = await service("web");
    const c = await company();
    for (const h of [1, 2, 3]) await fit(c.id, svc, at(h), { score: 70 + h });
    const page = await history(c.id, "web");
    expect(page.total).toBe(3);
    expect(page.items.map((i) => i.score)).toEqual([73, 72, 71]);
    expect(page.items.map((i) => i.seq)).toEqual(
      [...page.items.map((i) => i.seq)].sort((a, b) => b - a),
    );
  });

  test("offset 20 of 21 fits returns the oldest one", async () => {
    const svc = await service("web");
    const c = await company();
    for (let i = 1; i <= 21; i++) await fit(c.id, svc, at(i), { score: i });
    const page = await history(c.id, "web", "?offset=20");
    expect(page).toMatchObject({ total: 21, offset: 20 });
    expect(page.items.map((i) => i.score)).toEqual([1]);
    expect((await history(c.id, "web")).items).toHaveLength(20);
  });

  test("limit 21 is refused", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1));
    expect((await app.request(`/leads/${c.id}/fits/web?limit=21`)).status).toBe(400);
    expect((await app.request(`/leads/${c.id}/fits/web?offset=-1`)).status).toBe(400);
  });

  test("an unknown slug is 404", async () => {
    await service("web");
    const c = await company();
    expect((await app.request(`/leads/${c.id}/fits/nothing`)).status).toBe(404);
    expect((await app.request(`/leads/${crypto.randomUUID()}/fits/web`)).status).toBe(404);
  });

  test("a service the company has no fit for has an empty history", async () => {
    await service("web");
    const c = await company();
    expect(await history(c.id, "web")).toEqual({ total: 0, offset: 0, items: [] });
  });

  test("a fit's view takes its rules and threshold from its snapshot, not from the service as it is now", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1), {}, { ruleResult: RULE_RESULT });
    await db.update(services).set({ llmThreshold: 99, rules: [] }).where(eq(services.id, svc));
    const [item] = (await history(c.id, "web")).items;
    expect(item?.rules).toMatchObject({ score: 30, threshold: 25, passed: true });
    expect(item?.rules?.matches.map((m) => m.label)).toEqual(["Uses Google mail"]);
  });

  test("a rule miss renders from the snapshot with its reason", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1), {}, { ruleResult: RULE_RESULT });
    const [item] = (await history(c.id, "web")).items;
    const [miss] = item?.rules?.misses ?? [];
    expect(miss?.reason).toMatchObject({ kind: "short", needed: 2, found: 2 });
    expect(miss?.reason.kind === "short" && miss.reason.signals.map((s) => s.key)).toEqual([
      MX_KEY,
      "tech:ghost",
    ]);
  });

  test("a past fit renders after its signals were replaced and its rule was deleted", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(
      c.id,
      svc,
      at(1),
      { citations: [] },
      {
        ruleResult: RULE_RESULT,
        dossier: {
          company: { name: "Loman", domain: "loman.example", facts: {}, sourceFacts: [] },
          signals: [{ ...MX, ref: "s1", key: MX_KEY, firstSeenAt: at(-5).toISOString() }],
          ruleMatches: [],
          pages: [],
        },
      },
    );
    await db.delete(signals).where(eq(signals.companyId, c.id));
    await db.update(services).set({ rules: [] }).where(eq(services.id, svc));
    const [item] = (await history(c.id, "web")).items;
    expect(item?.rationale[0]?.citations[0]).toMatchObject({
      source: "signal",
      key: MX_KEY,
      signal: { type: "mx_provider" },
      firstSeenAt: at(-5).toISOString(),
    });
    expect(item?.rules?.matches[0]?.signals[0]).toMatchObject({
      key: MX_KEY,
      signal: { type: "mx_provider" },
      firstSeenAt: at(-5).toISOString(),
    });
  });

  test("a rule signal found in neither citations nor dossier has a null signal and its key", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1), { citations: [] }, { ruleResult: RULE_RESULT });
    const [item] = (await history(c.id, "web")).items;
    expect(item?.rules?.matches[0]?.signals).toEqual([
      { key: MX_KEY, signal: null, firstSeenAt: null, flagged: false },
    ]);
  });

  test("a flagged copy's view shows the flag and the lower adjusted score, and the fit before it shows neither", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1), {
      rationale: [{ text: "Stack fits", citationKeys: [MX_KEY, TECH_KEY] }],
      citations: [citation(MX), citation(TECH)],
    });
    await setFlag(db, c.id, TECH_KEY, true, at(2));
    const page = await history(c.id, "web");
    const [copy, before] = page.items;
    expect(page.total).toBe(2);
    expect(copy).toMatchObject({ trigger: "signal_flagged", adjustedScore: 40, citationsHeld: 1 });
    expect(copy?.rationale[0]?.citations.map((x) => x.source === "signal" && x.flagged)).toEqual([
      false,
      true,
    ]);
    expect(before).toMatchObject({ adjustedScore: 80, citationsHeld: 2 });
    expect(before?.rationale[0]?.citations.map((x) => x.source === "signal" && x.flagged)).toEqual([
      false,
      false,
    ]);
  });

  test("a citation snapshot in an old shape falls back to the dossier, or drops the chip, and fails neither page", async () => {
    const svc = await service("web");
    const c = await company();
    const old = { ...citation(MX), value: { old: "shape" } } as unknown as CitationSnapshot;
    const oldTech = { ...citation(TECH), value: { old: "shape" } } as unknown as CitationSnapshot;
    await fit(
      c.id,
      svc,
      at(1),
      {
        rationale: [{ text: "Stack fits", citationKeys: [MX_KEY, TECH_KEY] }],
        citations: [old, oldTech],
      },
      {
        dossier: {
          company: { name: "Loman", domain: "loman.example", facts: {}, sourceFacts: [] },
          signals: [{ ...MX, ref: "s1", key: MX_KEY, firstSeenAt: at(-5).toISOString() }],
          ruleMatches: [],
          pages: [],
        },
      },
    );
    const [item] = (await history(c.id, "web")).items;
    expect(item?.rationale[0]?.citations.map((x) => x.source === "signal" && x.key)).toEqual([
      MX_KEY,
    ]);
    const detail = await get<LeadDetail>(`/leads/${c.id}`);
    expect(detail.fits[0]?.latest.rationale[0]?.citations).toHaveLength(1);
  });

  test("a snapshot that no longer parses keeps its row's citations, and the page fills the service", async () => {
    const svc = await service("web");
    const c = await company();
    const row = await fit(c.id, svc, at(1));
    await db
      .update(fits)
      .set({ snapshot: { version: 1, dossier: { signals: "old shape" } } as never })
      .where(eq(fits.id, row.id));
    const [item] = (await history(c.id, "web")).items;
    expect(item).toMatchObject({ serviceSlug: "web", serviceName: "Service web" });
    expect(item?.rationale[0]?.citations).toHaveLength(1);
  });

  test("a v1 snapshot parses and renders in the history beside a v2 one", async () => {
    const svc = await service("web");
    const c = await company();
    const v1 = { version: 1, ruleResult: RULE_RESULT, promptHash: "1111111111111111" } as const;
    await fit(c.id, svc, at(1), { score: 61 }, v1);
    await fit(c.id, svc, at(2), { score: 62 }, { ruleResult: RULE_RESULT });
    const stored = await db.select({ snapshot: fits.snapshot }).from(fits).orderBy(fits.createdAt);
    expect(stored.map((f) => FitSnapshotSchema.parse(f.snapshot).version)).toEqual([1, 2]);

    const page = await history(c.id, "web");
    expect(page.items.map((i) => i.score)).toEqual([62, 61]);
    expect(page.items[1]).toMatchObject({ promptHash: "1111111111111111", ruleScore: 30 });
    expect(page.items[1]?.rules).not.toBeNull();
    expect(page.items[1]?.rationale[0]?.citations).toHaveLength(1);
  });

  test("a grandfathered fit has rules null and its rule score", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1), { ruleScore: 17 }, { trigger: "grandfathered", ruleResult: null });
    const [item] = (await history(c.id, "web")).items;
    expect(item).toMatchObject({ trigger: "grandfathered", rules: null, ruleScore: 17 });
  });

  test("a snapshot that no longer parses renders the fit without chips and does not fail the page", async () => {
    const svc = await service("web");
    const c = await company();
    const old = await fit(c.id, svc, at(1), { citations: [] }, { ruleResult: RULE_RESULT });
    await fit(c.id, svc, at(2), { score: 55 });
    await db
      .update(fits)
      .set({ snapshot: { version: 1, dossier: { signals: "old shape" } } as never })
      .where(eq(fits.id, old.id));
    const page = await history(c.id, "web");
    expect(page.items.map((i) => i.score)).toEqual([55, 80]);
    expect(page.items[1]).toMatchObject({ rules: null, ruleScore: 30 });
    expect(page.items[1]?.rationale[0]?.citations).toEqual([]);
  });
});

describe("industries in a snapshot", () => {
  test("a snapshot's industries are unchanged after an anchor edit and a re-match", async () => {
    const svc = await service("web");
    const c = await company();
    const anchorId = await tagCompany(db, c.id, { label: "Logistics" }, 0.8);
    const dossier = await db.transaction((tx) => buildDossier(tx, c.id, svc));
    await fit(c.id, svc, at(1), {}, { dossier });

    await updateAnchor(
      db,
      anchorId,
      { label: "Freight", description: "Freight forwarders" },
      at(2),
    );
    await db.delete(companyIndustries).where(eq(companyIndustries.companyId, c.id));

    const [item] = (await history(c.id, "web")).items;
    expect(item?.industries).toEqual([{ key: "logistics", label: "Logistics", score: 0.8 }]);
    const detail = await get<LeadDetail>(`/leads/${c.id}`);
    expect(detail.industries).toEqual([]);
    expect(detail.fits[0]?.latest.industries).toEqual(item?.industries);
  });

  test("an older snapshot without industries renders with none", async () => {
    const svc = await service("web");
    const c = await company();
    const built = await db.transaction((tx) => buildDossier(tx, c.id, svc));
    const { industries: _, ...withoutTags } = built.company;
    await fit(c.id, svc, at(1), {}, { dossier: { ...built, company: withoutTags } });
    const [item] = (await history(c.id, "web")).items;
    expect(item?.industries).toEqual([]);
  });
});

describe("lead detail fits", () => {
  test("the lead detail carries each service's latest fit, its total, and live rulesPass and ranks", async () => {
    const web = await service("web");
    const c = await company();
    await fit(c.id, web, at(1), { score: 60 });
    await fit(c.id, web, at(2), { score: 75 });
    await db.update(services).set({ rules: [] }).where(eq(services.id, web));
    await db.transaction((tx) => evaluateCompany(tx, c.id, T0));
    const detail = await get<LeadDetail>(`/leads/${c.id}`);
    expect(detail.fits).toHaveLength(1);
    expect(detail.fits[0]).toMatchObject({
      serviceSlug: "web",
      total: 2,
      rulesPass: false,
      ranks: false,
      latest: { score: 75 },
    });
  });

  test("a service with no fit is not in fits and still has its evaluation", async () => {
    await service("web");
    const c = await company();
    const detail = await get<LeadDetail>(`/leads/${c.id}`);
    expect(detail.fits).toEqual([]);
    expect(detail.evaluations.map((e) => e.serviceSlug)).toEqual(["web"]);
  });
});

describe("the contact mark", () => {
  const marked = async (companyId: string) =>
    [...(await contactedFits(db, companyId))].map(([id, times]) => [
      id,
      times.map((d) => d.getTime()),
    ]);

  test("the fit that was current when the lead was contacted carries that time, and the fits before and after it carry none", async () => {
    const svc = await service("web");
    const c = await company();
    for (const h of [1, 3, 5]) await fit(c.id, svc, at(h), { score: 60 + h });
    await contact(c.id, at(4));
    const page = await history(c.id, "web");
    expect(page.items.map((i) => [i.score, i.contactedAt])).toEqual([
      [65, []],
      [63, [at(4).toISOString()]],
      [61, []],
    ]);
  });

  test("a flag's copy made before the contact is the marked fit, not the fit it replaced", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1), {
      rationale: [{ text: "Stack fits", citationKeys: [MX_KEY, TECH_KEY] }],
      citations: [citation(MX), citation(TECH)],
    });
    await setFlag(db, c.id, TECH_KEY, true, at(2));
    await contact(c.id, at(3));
    const [copy, before] = (await history(c.id, "web")).items;
    expect(copy?.contactedAt).toEqual([at(3).toISOString()]);
    expect(before?.contactedAt).toEqual([]);
  });

  test("a lead contacted twice marks the fit current at each time, and one fit current at both carries both times", async () => {
    const svc = await service("web");
    const c = await company();
    for (const h of [1, 5]) await fit(c.id, svc, at(h));
    await contact(c.id, at(2));
    await contact(c.id, at(3));
    await contact(c.id, at(6));
    const [late, early] = (await history(c.id, "web")).items;
    expect(early?.contactedAt).toEqual([at(2).toISOString(), at(3).toISOString()]);
    expect(late?.contactedAt).toEqual([at(6).toISOString()]);
  });

  test("a contact after a re-qualify reset marks the fit current then and leaves the earlier mark where it was", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1));
    await contact(c.id, at(2));
    await db
      .insert(leadTransitions)
      .values({ companyId: c.id, toStatus: "new", actor: "willy", at: at(3), reset: true });
    await fit(c.id, svc, at(4));
    await contact(c.id, at(5));
    const [second, first] = (await history(c.id, "web")).items;
    expect(first?.contactedAt).toEqual([at(2).toISOString()]);
    expect(second?.contactedAt).toEqual([at(5).toISOString()]);
  });

  test("a contact before any fit of a service marks none of its fits", async () => {
    const svc = await service("web");
    const c = await company();
    await contact(c.id, at(1));
    await fit(c.id, svc, at(2));
    expect(await marked(c.id)).toEqual([]);
  });

  test("the mark is the same on page two as when the fit is the latest", async () => {
    const svc = await service("web");
    const c = await company();
    await fit(c.id, svc, at(1));
    await contact(c.id, at(2));
    const alone = (await history(c.id, "web")).items[0];
    expect((await get<LeadDetail>(`/leads/${c.id}`)).fits[0]?.latest.contactedAt).toEqual([
      at(2).toISOString(),
    ]);
    await fit(c.id, svc, at(3));
    const paged = await fitHistory(db, c.id, "web", 1, 1);
    expect(paged?.items[0]?.id).toBe(alone?.id);
    expect(paged?.items[0]?.contactedAt).toEqual(alone?.contactedAt as string[]);
    expect(alone?.contactedAt).toEqual([at(2).toISOString()]);
  });

  test("each service's fit is marked on its own", async () => {
    const web = await service("web");
    const mail = await service("mail");
    const c = await company();
    await fit(c.id, web, at(1));
    await fit(c.id, mail, at(5));
    await contact(c.id, at(3));
    expect((await history(c.id, "web")).items[0]?.contactedAt).toEqual([at(3).toISOString()]);
    expect((await history(c.id, "mail")).items[0]?.contactedAt).toEqual([]);
  });
});
