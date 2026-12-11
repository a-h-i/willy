import { beforeEach, describe, expect, test } from "bun:test";
import type { LeadStatus } from "@willy/shared";
import type { Db } from "../src/db/client";
import { leads } from "../src/db/schema";
import { edge, insertCompany, stepNode } from "./engine-fixtures";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const NOW = new Date("2026-12-01T10:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000);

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

const staleDoc = (config: unknown) => ({
  nodes: [
    { id: "click", type: "click", config: {} },
    { id: "stale", type: "stale", config },
  ],
  edges: [edge("click", "stale")],
});

/** A company with a lead in `status` (none when null) and a finding of each kind at each age in days. */
async function company(
  domain: string,
  status: LeadStatus | null,
  findings: { kind: string; age: number; flag?: boolean }[] = [],
): Promise<string> {
  const { id } = await insertCompany(db, domain);
  if (status) await db.insert(leads).values({ companyId: id, status, statusAt: NOW });
  for (const f of findings) {
    clock = daysAgo(f.age);
    const res = await send("POST", `/entities/company/${id}/evidence`, {
      kind: f.kind,
      value: "brief",
      source: { url: `https://${domain}/` },
    });
    expect(res.status).toBe(201);
    if (f.flag) {
      const { evidenceId } = (await res.json()) as { evidenceId: string };
      expect((await send("PUT", `/evidence/${evidenceId}/flag`)).status).toBeLessThan(300);
    }
  }
  clock = NOW;
  return id;
}

const subscribedRuns = async (companyId: string, pipelineId: string) => {
  const res = await send("GET", `/entities/company/${companyId}/runs`);
  const runs = (await res.json()) as { pipelineId: string }[];
  return runs.filter((r) => r.pipelineId === pipelineId).length;
};

describe("the stale node", () => {
  test("emits the companies with an open lead whose newest finding of the kind is old, oldest first, up to the limit", async () => {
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
    const emitter = await create(
      staleDoc({ kind: "research.brief", olderThanDays: 30, limit: 3 }),
      "Refresh",
    );
    const subscriber = await create(
      {
        nodes: [
          {
            id: "sub",
            type: "subscribe",
            config: { outputs: [{ pipelineId: emitter, nodeId: "stale" }] },
          },
          stepNode("b", "beta"),
        ],
        edges: [edge("sub", "b")],
      },
      "Research",
    );

    expect((await send("POST", `/pipelines/${emitter}/runs`, {})).status).toBe(201);

    const started = async (ids: string[]) =>
      Promise.all(ids.map((id) => subscribedRuns(id, subscriber)));
    expect(await started([oldest, older, flaggedFresh])).toEqual([1, 1, 1]);
    expect(await started([beyondLimit, refreshed, none, otherKind, lost, noLead])).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
  });

  test("a save refuses a config out of range", async () => {
    const res = await send("POST", "/pipelines", {
      name: "Refresh",
      doc: staleDoc({ kind: "Research Brief", olderThanDays: 0, limit: 501 }),
    });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: (string | number)[] }[] };
    expect(body.issues.map((i) => i.path.join(".")).sort()).toEqual([
      "doc.nodes.1.config.kind",
      "doc.nodes.1.config.limit",
      "doc.nodes.1.config.olderThanDays",
    ]);
  });
});
