import { beforeEach, describe, expect, test } from "bun:test";
import {
  type FitHistoryPage,
  type LeadCardPage,
  type LeadDetail,
  type RequalifyResult,
  type Rule,
  type Signal,
  signalKey,
  type Transition,
} from "@willy/shared";
import type { Db } from "../src/db/client";
import { companies, jobs, services, signalFirstSeen, signals } from "../src/db/schema";
import { refreshLead } from "../src/leads/refresh";
import { evaluateCompany } from "../src/rules/evaluate";
import { ACTIVATED, insertFit, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00Z");
let app: App;
let db: Db;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const get = async <T>(path: string) => (await (await send("GET", path)).json()) as T;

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
  observedAt: NOW.toISOString(),
};
const MX_KEY = signalKey(MX);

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

async function company(domain: string) {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.insert(signals).values({
    companyId: row.id,
    step: MX.step,
    type: MX.type,
    value: MX.value,
    url: MX.url,
    strength: MX.strength,
    evidence: MX.evidence ?? null,
    observedAt: NOW,
    key: MX_KEY,
  });
  await db.insert(signalFirstSeen).values({ companyId: row.id, key: MX_KEY, firstSeenAt: NOW });
  await db.transaction((tx) => evaluateCompany(tx, row.id, NOW, "signals"));
  return row;
}

async function fit(companyId: string, serviceId: string, score: number) {
  await insertFit(db, {
    companyId,
    serviceId,
    score,
    rationale: [{ text: "Runs on Google mail", citationKeys: [MX_KEY] }],
    disqualifiers: [],
    citations: [
      {
        source: "signal",
        key: MX_KEY,
        type: MX.type,
        step: MX.step,
        strength: MX.strength,
        value: MX.value,
        url: MX.url,
        evidence: MX.evidence,
        observedAt: MX.observedAt,
        firstSeenAt: MX.observedAt,
      },
    ],
    ruleScore: 30,
    model: "qwen3:32b",
    promptVersion: "qualify-v1",
    createdAt: NOW,
  });
  await db.transaction((tx) => refreshLead(tx, companyId, NOW));
}

beforeEach(async () => {
  ({ app, db } = await testApp({ now: () => NOW }));
});

describe("lead routes", () => {
  test("lead detail returns 404 for an unknown company", async () => {
    expect((await send("GET", `/leads/${crypto.randomUUID()}`)).status).toBe(404);
    const svc = await service("web");
    const good = await company("good.example");
    await fit(good.id, svc, 80);
    const detail = await get<LeadDetail>(`/leads/${good.id}`);
    expect(detail.fits[0]?.serviceSlug).toBe("web");
  });

  test("a service's fit history returns its fits and refuses a bad page size", async () => {
    const svc = await service("web");
    const c = await company("loman.example");
    await fit(c.id, svc, 80);
    const page = await get<FitHistoryPage>(`/leads/${c.id}/fits/web?limit=1`);
    expect(page).toMatchObject({ total: 1, offset: 0, items: [{ serviceSlug: "web", score: 80 }] });
    expect((await send("GET", `/leads/${c.id}/fits/web?limit=0`)).status).toBe(400);
    expect((await send("GET", `/leads/${c.id}/fits/nothing`)).status).toBe(404);
  });

  test("lead detail carries the status time and whether a user acted", async () => {
    const c = await company("loman.example");
    expect(await get<LeadDetail>(`/leads/${c.id}`)).toMatchObject({
      status: "new",
      statusAt: NOW.toISOString(),
      userActed: false,
    });
    await send("POST", `/leads/${c.id}/transitions`, { to: "do_not_contact" });
    expect(await get<LeadDetail>(`/leads/${c.id}`)).toMatchObject({
      status: "do_not_contact",
      userActed: true,
    });
  });

  test("flag route changes the lead's evaluation", async () => {
    await service("web");
    const c = await company("loman.example");
    expect((await get<LeadDetail>(`/leads/${c.id}`)).evaluations[0]?.score).toBe(30);
    const flag = await send("POST", `/leads/${c.id}/flags`, { signalKey: MX_KEY, flagged: true });
    expect(flag.status).toBe(204);
    expect((await get<LeadDetail>(`/leads/${c.id}`)).evaluations[0]?.score).toBe(0);
    expect(await get<Record<string, number>>("/signals/flag-counts")).toEqual({ mx_provider: 1 });
    const unknown = await send("POST", `/leads/${c.id}/flags`, {
      signalKey: "nope",
      flagged: true,
    });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: string }).error).toBe("unknown_signal");
  });

  test("requalify queues a fit and reports skips", async () => {
    const svc = await service("web");
    const c = await company("loman.example");
    const first = await send("POST", `/leads/${c.id}/requalify`, {});
    expect(first.status).toBe(200);
    expect((await first.json()) as RequalifyResult).toEqual({ queued: 1, skipped: [] });
    expect(await db.select().from(jobs)).toHaveLength(1);
    await db.update(jobs).set({ status: "leased" });
    expect(
      (await (
        await send("POST", `/leads/${c.id}/requalify`, { service: "web" })
      ).json()) as RequalifyResult,
    ).toEqual({
      queued: 0,
      skipped: [{ service: "web", reason: "running" }],
    });
    expect((await send("POST", `/leads/${c.id}/requalify`, { service: "nope" })).status).toBe(404);
    expect(svc).toBeTruthy();
  });

  test("requalify refuses a disqualified service and resets a do-not-contact lead", async () => {
    const dq: Rule = { ...MX_GOOGLE, id: "dq", effect: { disqualify: true } };
    await service("web", [dq]);
    const c = await company("loman.example");
    const res = await send("POST", `/leads/${c.id}/requalify`, { service: "web" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("rules_disqualified");
    await send("POST", `/leads/${c.id}/transitions`, { to: "do_not_contact" });
    const dnc = await send("POST", `/leads/${c.id}/requalify`, {});
    expect(dnc.status).toBe(200);
    expect(await get<LeadDetail>(`/leads/${c.id}`)).toMatchObject({
      status: "new",
      prospect: true,
    });
  });

  test("the lead view and its board card say whether it is a prospect", async () => {
    await service("web");
    const c = await company("loman.example");
    expect((await get<LeadDetail>(`/leads/${c.id}`)).prospect).toBe(true);
    await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    expect((await get<LeadDetail>(`/leads/${c.id}`)).prospect).toBe(false);
    const contacted = await get<LeadCardPage>("/leads/contacted");
    expect(contacted.items.map((card) => [card.companyId, card.prospect])).toEqual([[c.id, false]]);
    await send("POST", `/leads/${c.id}/transitions`, { to: "ready" });
    const ready = await get<LeadCardPage>("/leads/ready");
    expect(ready.items.map((card) => [card.companyId, card.prospect])).toEqual([[c.id, true]]);
  });

  test("the transition route ignores a reset field in its body", async () => {
    await service("web");
    const c = await company("loman.example");
    await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    const res = await send("POST", `/leads/${c.id}/transitions`, { to: "cold", reset: true });
    expect(res.status).toBe(201);
    expect(((await res.json()) as Transition).reset).toBe(false);
    expect((await get<LeadDetail>(`/leads/${c.id}`)).prospect).toBe(false);
    expect(await db.select().from(jobs)).toEqual([]);
  });

  test("every move of a contacted lead back to ready through the route is a reset", async () => {
    await service("web");
    const c = await company("loman.example");
    await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    for (const body of [{ to: "ready" }, { to: "ready", reset: false }]) {
      const res = await send("POST", `/leads/${c.id}/transitions`, {
        ...body,
        expectedFrom: "contacted",
      });
      expect(res.status).toBe(201);
      expect((await res.json()) as Transition).toMatchObject({ to: "ready", reset: true });
      expect(await get<LeadDetail>(`/leads/${c.id}`)).toMatchObject({
        status: "ready",
        prospect: true,
      });
      await send("POST", `/leads/${c.id}/transitions`, { to: "contacted", services: ["web"] });
    }
    expect(await db.select().from(jobs)).toHaveLength(1);
  });
});
