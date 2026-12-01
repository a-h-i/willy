import { beforeEach, describe, expect, test } from "bun:test";
import {
  type LeadDetail,
  type LeadList,
  type RequalifyResult,
  type Rule,
  type Signal,
  signalKey,
} from "@willy/shared";
import type { Db } from "../src/db/client";
import { companies, fits, jobs, services, signalFirstSeen, signals } from "../src/db/schema";
import { refreshLead } from "../src/leads/refresh";
import { evaluateCompany } from "../src/rules/evaluate";
import { testApp } from "./helpers";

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
  await db.transaction((tx) => evaluateCompany(tx, row.id, NOW));
  return row;
}

async function fit(companyId: string, serviceId: string, score: number) {
  await db.insert(fits).values({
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
  test("queue lists a qualified lead with breakdown and top service", async () => {
    const svc = await service("web");
    const good = await company("good.example");
    await fit(good.id, svc, 80);
    const queue = await get<LeadList>("/leads");
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]).toMatchObject({
      domain: "good.example",
      status: "qualified",
      topService: { slug: "web" },
    });
    expect(queue.items[0]?.breakdown.length).toBeGreaterThan(0);
  });

  test("queue filters to below-cutoff leads", async () => {
    const svc = await service("web");
    const good = await company("good.example");
    await fit(good.id, svc, 80);
    const low = await company("low.example");
    await fit(low.id, svc, 10);
    const below = await get<LeadList>("/leads?reason=below_cutoff");
    expect(below.items.map((i) => i.domain)).toEqual(["low.example"]);
    expect(below.counts.below_cutoff).toBe(1);
    const both = await get<LeadList>("/leads?status=qualified,not_a_fit");
    expect(both.items.map((i) => i.domain).sort()).toEqual(["good.example", "low.example"]);
    expect((await send("GET", "/leads?status=bogus")).status).toBe(400);
  });

  test("lead detail returns 404 for an unknown company", async () => {
    expect((await send("GET", `/leads/${crypto.randomUUID()}`)).status).toBe(404);
    const svc = await service("web");
    const good = await company("good.example");
    await fit(good.id, svc, 80);
    const detail = await get<LeadDetail>(`/leads/${good.id}`);
    expect(detail.fits[0]?.serviceSlug).toBe("web");
  });

  test("clearing do-not-contact returns 409 do_not_contact_permanent", async () => {
    const c = await company("loman.example");
    const set = await send("PUT", `/leads/${c.id}/status`, {
      status: "do_not_contact",
      reason: "asked",
    });
    expect(set.status).toBe(204);
    const clear = await send("PUT", `/leads/${c.id}/status`, { status: null });
    expect(clear.status).toBe(409);
    expect(((await clear.json()) as { error: string }).error).toBe("do_not_contact_permanent");
    expect(
      (await send("PUT", `/leads/${crypto.randomUUID()}/status`, { status: "not_a_fit" })).status,
    ).toBe(404);
    expect((await get<LeadDetail>(`/leads/${c.id}`)).status).toBe("do_not_contact");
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

  test("requalify refuses a disqualified service and a do-not-contact lead", async () => {
    const dq: Rule = { ...MX_GOOGLE, id: "dq", effect: { disqualify: true } };
    await service("web", [dq]);
    const c = await company("loman.example");
    const res = await send("POST", `/leads/${c.id}/requalify`, { service: "web" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("rules_disqualified");
    await send("PUT", `/leads/${c.id}/status`, { status: "do_not_contact" });
    const dnc = await send("POST", `/leads/${c.id}/requalify`, {});
    expect(dnc.status).toBe(409);
    expect(((await dnc.json()) as { error: string }).error).toBe("do_not_contact");
  });
});
