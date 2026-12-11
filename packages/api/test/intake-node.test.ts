import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadStatus } from "@willy/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, evidence, leads, runNodes } from "../src/db/schema";
import { edge, insertCompany, stepNode } from "./engine-fixtures";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY);

let app: App;
let db: Db;
let clock: Date;

beforeEach(async () => {
  clock = NOW;
  ({ app, db } = await testApp({ now: () => clock }));
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function create(doc: unknown, name: string): Promise<string> {
  const res = await send("POST", "/pipelines", { name, doc });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

const intakeDoc = (config: unknown) => ({
  nodes: [
    { id: "click", type: "click", config: {} },
    { id: "intake", type: "intake", config },
  ],
  edges: [edge("click", "intake")],
});

/** A company with a lead in `status` (none when null) and a finding of each kind at each age in days. */
async function company(
  domain: string,
  status: LeadStatus | null,
  findings: { kind: string; age: number; value?: unknown; flag?: boolean }[] = [],
): Promise<string> {
  const { id } = await insertCompany(db, domain);
  if (status) await db.insert(leads).values({ companyId: id, status, statusAt: NOW });
  for (const f of findings) await finding(id, domain, f);
  return id;
}

async function finding(
  id: string,
  domain: string,
  f: { kind: string; age: number; value?: unknown; flag?: boolean },
): Promise<void> {
  clock = daysAgo(f.age);
  const res = await send("POST", `/entities/company/${id}/evidence`, {
    kind: f.kind,
    value: f.value ?? "brief",
    source: { url: `https://${domain}/` },
  });
  expect(res.status).toBe(201);
  if (f.flag) {
    const { evidenceId } = (await res.json()) as { evidenceId: string };
    expect((await send("PUT", `/evidence/${evidenceId}/flag`)).status).toBeLessThan(300);
  }
  clock = NOW;
}

/** An intake pipeline and a subscriber over it; the subscriber's run finishes at once unless `slow`. */
async function pipelines(config: unknown, slow = false) {
  const emitter = await create(intakeDoc(config), "Intake");
  const subscribe = {
    id: "sub",
    type: "subscribe",
    config: { outputs: [{ pipelineId: emitter, nodeId: "intake" }] },
  };
  const subscriber = await create(
    slow
      ? { nodes: [subscribe, stepNode("b", "beta")], edges: [edge("sub", "b")] }
      : { nodes: [subscribe], edges: [] },
    "Subscriber",
  );
  return { emitter, subscriber };
}

/** Fires the emitter and returns its intake outcome. */
async function fire(emitter: string): Promise<unknown> {
  const res = await send("POST", `/pipelines/${emitter}/runs`, {});
  expect(res.status).toBe(201);
  const { runId } = (await res.json()) as { runId: string };
  const [node] = await db
    .select({ outcome: runNodes.outcome, error: runNodes.error })
    .from(runNodes)
    .where(and(eq(runNodes.runId, runId), eq(runNodes.nodeId, "intake")));
  if (node?.error) throw new Error(node.error);
  return node?.outcome;
}

const reached = async (ids: string[], subscriber: string) =>
  Promise.all(
    ids.map(async (id) => {
      const res = await send("GET", `/entities/company/${id}/runs`);
      return ((await res.json()) as { pipelineId: string }[]).filter(
        (r) => r.pipelineId === subscriber,
      ).length;
    }),
  );

describe("the intake node", () => {
  test("finding older than N days: open leads only, flagged findings ignored, oldest first, up to the limit", async () => {
    const oldest = await company("oldest.example", "new", [{ kind: "research.brief", age: 100 }]);
    const older = await company("older.example", "contacted", [
      { kind: "research.brief", age: 60 },
    ]);
    const beyondLimit = await company("beyond.example", "talking", [
      { kind: "research.brief", age: 40 },
    ]);
    const refreshed = await company("fresh.example", "ready", [
      { kind: "research.brief", age: 100 },
      { kind: "research.brief", age: 1 },
    ]);
    const flaggedFresh = await company("flagged.example", "replied", [
      { kind: "research.brief", age: 50 },
      { kind: "research.brief", age: 1, flag: true },
    ]);
    const none = await company("none.example", "new");
    const otherKind = await company("other.example", "new", [
      { kind: "research.traits", age: 300 },
    ]);
    const lost = await company("lost.example", "lost", [{ kind: "research.brief", age: 200 }]);
    const noLead = await company("nolead.example", null, [{ kind: "research.brief", age: 200 }]);
    const { emitter, subscriber } = await pipelines({
      finding: { kind: "research.brief", olderThanDays: 30 },
      limit: 3,
    });

    expect(await fire(emitter)).toEqual({ matched: 3, scanned: 3, capped: false });

    expect(await reached([oldest, older, flaggedFresh], subscriber)).toEqual([1, 1, 1]);
    expect(
      await reached([beyondLimit, refreshed, none, otherKind, lost, noLead], subscriber),
    ).toEqual([0, 0, 0, 0, 0, 0]);
  });

  test("finding within N days", async () => {
    const recent = await company("recent.example", "new", [{ kind: "research.brief", age: 3 }]);
    const old = await company("old.example", "new", [{ kind: "research.brief", age: 90 }]);
    const { emitter, subscriber } = await pipelines({
      finding: { kind: "research.brief", withinDays: 7 },
      limit: 10,
    });

    await fire(emitter);

    expect(await reached([recent, old], subscriber)).toEqual([1, 0]);
  });

  test("changedSinceEmitted emits a company with the kind once, and again after the kind is newer", async () => {
    const changing = await company("changing.example", "new", [{ kind: "research.brief", age: 5 }]);
    const steady = await company("steady.example", "new", [{ kind: "research.brief", age: 5 }]);
    const without = await company("without.example", "new", [{ kind: "fact.x", age: 5 }]);
    const flaggedOnly = await company("flaggedonly.example", "new", [
      { kind: "research.brief", age: 5, flag: true },
    ]);
    const { emitter, subscriber } = await pipelines({
      changedSinceEmitted: "research.brief",
      limit: 10,
    });
    const all = [changing, steady, without, flaggedOnly];

    expect(await fire(emitter)).toEqual({ matched: 2, scanned: 2, capped: false });
    expect(await reached(all, subscriber)).toEqual([1, 1, 0, 0]);

    clock = new Date(NOW.getTime() + DAY);
    expect(await fire(emitter)).toEqual({ matched: 0, scanned: 0, capped: false });

    await finding(changing, "changing.example", { kind: "research.brief", age: -2 });
    clock = new Date(NOW.getTime() + 3 * DAY);
    expect(await fire(emitter)).toEqual({ matched: 1, scanned: 1, capped: false });
    expect(await reached(all, subscriber)).toEqual([2, 1, 0, 0]);
  });

  test("notEmittedWithinDays skips the companies this node emitted lately", async () => {
    const stale = await company("stale.example", "new", [{ kind: "research.brief", age: 100 }]);
    const { emitter, subscriber } = await pipelines({
      finding: { kind: "research.brief", olderThanDays: 30 },
      notEmittedWithinDays: 30,
      limit: 10,
    });

    await fire(emitter);
    clock = new Date(NOW.getTime() + 10 * DAY);
    expect(await fire(emitter)).toEqual({ matched: 0, scanned: 0, capped: false });
    clock = new Date(NOW.getTime() + 31 * DAY);
    await fire(emitter);

    expect(await reached([stale], subscriber)).toEqual([2]);
  });

  test("another intake node's emissions do not count", async () => {
    const id = await company("shared.example", "new", [{ kind: "research.brief", age: 100 }]);
    const config = {
      finding: { kind: "research.brief", olderThanDays: 30 },
      notEmittedWithinDays: 30,
      limit: 10,
    };
    const first = await pipelines(config);
    const second = await pipelines(config);

    await fire(first.emitter);
    await fire(second.emitter);

    expect(await reached([id], second.subscriber)).toEqual([1]);
  });

  test("created and modified bounds", async () => {
    const brandNew = await company("brandnew.example", "new", [{ kind: "k.a", age: 100 }]);
    const aged = await company("aged.example", "new", [{ kind: "k.a", age: 1 }]);
    await db
      .update(companies)
      .set({ firstSeenAt: daysAgo(2) })
      .where(eq(companies.id, brandNew));
    await db
      .update(companies)
      .set({ firstSeenAt: daysAgo(200) })
      .where(eq(companies.id, aged));
    const created = await pipelines({ created: { withinDays: 10 }, limit: 10 });
    const createdOld = await pipelines({ created: { olderThanDays: 10 }, limit: 10 });
    const modified = await pipelines({ modified: { olderThanDays: 30 }, limit: 10 });
    const modifiedNew = await pipelines({ modified: { withinDays: 30 }, limit: 10 });

    for (const p of [created, createdOld, modified, modifiedNew]) await fire(p.emitter);

    expect(await reached([brandNew, aged], created.subscriber)).toEqual([1, 0]);
    expect(await reached([brandNew, aged], createdOld.subscriber)).toEqual([0, 1]);
    expect(await reached([brandNew, aged], modified.subscriber)).toEqual([1, 0]);
    expect(await reached([brandNew, aged], modifiedNew.subscriber)).toEqual([0, 1]);
  });

  test("companies with no evidence come first, then the least recently modified", async () => {
    const recent = await company("recent.example", "new", [{ kind: "k.a", age: 1 }]);
    const middle = await company("middle.example", "new", [{ kind: "k.a", age: 10 }]);
    const empty = await company("empty.example", "new");
    const { emitter, subscriber } = await pipelines({ limit: 2 });

    await fire(emitter);

    expect(await reached([empty, middle, recent], subscriber)).toEqual([1, 1, 0]);
  });

  test("a company with an active run of a subscribed pipeline takes no slot", async () => {
    const busy = await company("busy.example", "new", [{ kind: "research.brief", age: 100 }]);
    const next = await company("next.example", "new", [{ kind: "research.brief", age: 90 }]);
    const { emitter, subscriber } = await pipelines(
      { finding: { kind: "research.brief", olderThanDays: 30 }, limit: 1 },
      true,
    );

    expect(await fire(emitter)).toEqual({ matched: 1, scanned: 1, capped: false });
    expect(await fire(emitter)).toEqual({ matched: 1, scanned: 1, capped: false });

    expect(await reached([busy, next], subscriber)).toEqual([1, 1]);
  });

  test("a condition over the view and seenAt narrows the candidates", async () => {
    const wanted = await company("wanted.example", "new", [
      { kind: "research.brief", age: 5 },
      { kind: "fit", age: 20 },
    ]);
    const fitNewer = await company("fitnewer.example", "new", [
      { kind: "research.brief", age: 20 },
      { kind: "fit", age: 5 },
    ]);
    const noFit = await company("nofit.example", "new", [{ kind: "research.brief", age: 5 }]);
    const { emitter, subscriber } = await pipelines({
      finding: { kind: "research.brief", withinDays: 30 },
      condition: '!("fit" in seenAt) || seenAt["research.brief"] > seenAt["fit"]',
      limit: 10,
    });

    expect(await fire(emitter)).toEqual({ matched: 2, scanned: 3, capped: false });

    expect(await reached([wanted, fitNewer, noFit], subscriber)).toEqual([1, 0, 1]);
  });

  test("a condition that never matches stops at 1000 scanned and reports capped", async () => {
    const rows = await db
      .insert(companies)
      .values(Array.from({ length: 1100 }, (_, i) => ({ domain: `bulk${i}.example`, name: "b" })))
      .returning({ id: companies.id });
    await db
      .insert(leads)
      .values(rows.map(({ id }) => ({ companyId: id, status: "new" as const, statusAt: NOW })));
    const { emitter } = await pipelines({ condition: "false", limit: 5 });

    expect(await fire(emitter)).toEqual({ matched: 0, scanned: 1000, capped: true });
  });

  test("a match past the first 100 candidates is found and counts as scanned", async () => {
    const rows = await db
      .insert(companies)
      .values(Array.from({ length: 150 }, (_, i) => ({ domain: `row${i}.example`, name: "r" })))
      .returning({ id: companies.id, domain: companies.domain });
    await db
      .insert(leads)
      .values(rows.map(({ id }) => ({ companyId: id, status: "new" as const, statusAt: NOW })));
    const target = rows.map((r) => r).sort((a, b) => (a.id < b.id ? -1 : 1))[130];
    const { emitter, subscriber } = await pipelines({
      condition: `entity.domain == "${target?.domain}"`,
      limit: 1,
    });

    const outcome = (await fire(emitter)) as { matched: number; scanned: number; capped: boolean };

    expect(outcome.matched).toBe(1);
    expect(outcome.scanned).toBe(131);
    expect(outcome.capped).toBe(false);
    expect(await reached([target?.id ?? ""], subscriber)).toEqual([1]);
  });

  test("exactly 1000 candidates all read is not capped", async () => {
    const rows = await db
      .insert(companies)
      .values(Array.from({ length: 1000 }, (_, i) => ({ domain: `all${i}.example`, name: "a" })))
      .returning({ id: companies.id });
    await db
      .insert(leads)
      .values(rows.map(({ id }) => ({ companyId: id, status: "new" as const, statusAt: NOW })));
    const { emitter } = await pipelines({ condition: "false", limit: 5 });

    expect(await fire(emitter)).toEqual({ matched: 0, scanned: 1000, capped: false });
  });

  test("changedSinceEmitted compares when the finding was stored, not when it was seen", async () => {
    const id = await company("stored.example", "new", [{ kind: "research.brief", age: 5 }]);
    const { emitter, subscriber } = await pipelines({
      changedSinceEmitted: "research.brief",
      limit: 10,
    });
    await fire(emitter);
    await db.insert(evidence).values({
      entityType: "company",
      entityId: id,
      kind: "research.brief",
      value: "late",
      sourceUrl: "https://stored.example/",
      seenAt: daysAgo(50),
      sourceKind: "step",
      createdAt: new Date(NOW.getTime() + DAY),
    });
    clock = new Date(NOW.getTime() + 2 * DAY);

    await fire(emitter);

    expect(await reached([id], subscriber)).toEqual([2]);
  });

  test("a company with no evidence is older than any bound, never within one", async () => {
    const empty = await company("blank.example", "new");
    const older = await pipelines({ modified: { olderThanDays: 30 }, limit: 10 });
    const within = await pipelines({ modified: { withinDays: 30 }, limit: 10 });

    await fire(older.emitter);
    await fire(within.emitter);

    expect(await reached([empty], older.subscriber)).toEqual([1]);
    expect(await reached([empty], within.subscriber)).toEqual([0]);
  });

  test("a condition that errors stops the run at the node", async () => {
    await company("one.example", "new", [{ kind: "k.a", age: 1 }]);
    const { emitter } = await pipelines({ condition: 'view["missing"] > 1', limit: 5 });

    await expect(fire(emitter)).rejects.toThrow(/missing/);
  });

  test("a save refuses configs out of range or ill-typed", async () => {
    const res = await send("POST", "/pipelines", {
      name: "Intake",
      doc: intakeDoc({
        finding: { kind: "Research Brief", olderThanDays: 0 },
        changedSinceEmitted: "Bad Kind",
        notEmittedWithinDays: 4000,
        created: { withinDays: 0 },
        condition: "1 + 1",
        limit: 201,
      }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: (string | number)[] }[] };
    expect(body.issues.map((i) => i.path.join(".")).sort()).toEqual([
      "doc.nodes.1.config.changedSinceEmitted",
      "doc.nodes.1.config.condition",
      "doc.nodes.1.config.created.withinDays",
      "doc.nodes.1.config.finding.kind",
      "doc.nodes.1.config.finding.olderThanDays",
      "doc.nodes.1.config.limit",
      "doc.nodes.1.config.notEmittedWithinDays",
    ]);
  });
});
