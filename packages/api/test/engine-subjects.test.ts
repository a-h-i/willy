import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { startRun } from "../src/engine";
import { createWorkerToken } from "../src/workers/tokens";
import { insertCompany, insertPipeline, stepNode } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;
let other: EntityRef;
let third: EntityRef;
let api: ReturnType<typeof workerApi>;

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  company = await insertCompany(db, "acme.example");
  other = await insertCompany(db, "other.example");
  third = await insertCompany(db, "third.example");
  const { token } = await createWorkerToken(db, "w");
  api = workerApi(app, token, { capabilities: ["tool:alpha"] });
});

const finding = (kind: string, subject?: unknown) => ({
  kind,
  value: kind,
  source: { url: "https://acme.example/" },
  seenAt: "2026-12-01T00:00:00Z",
  ...(subject === undefined ? {} : { subject }),
});

/** Starts a one-step run on the company and completes its step with these findings. */
async function completeWith(findings: unknown[]) {
  const pipelineId = await insertPipeline(db, { nodes: [stepNode("a", "alpha")], edges: [] });
  await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
  );
  const [job] = (await (await api.claim(5)).json()) as { id: string; leaseToken: string }[];
  if (!job) throw new Error("no job");
  return api.complete(job.id, job.leaseToken, { findings });
}

const kinds = async (entity: EntityRef) => {
  const res = await app.request(`/entities/company/${entity.id}/view`);
  return Object.keys(((await res.json()) as { findings: Record<string, unknown> }).findings).sort();
};

describe("subject findings", () => {
  test("a subject by id or by domain lands on that company, a finding without one on the run's entity", async () => {
    const res = await completeWith([
      finding("about.own"),
      finding("about.other", other),
      finding("about.third", { type: "company", domain: "third.example" }),
    ]);
    expect(res.status).toBe(204);
    expect(await kinds(company)).toEqual(["about.own"]);
    expect(await kinds(other)).toEqual(["about.other"]);
    expect(await kinds(third)).toEqual(["about.third"]);
  });

  test("an unknown company id or domain, or a subject that is not a company, is invalid and stores nothing", async () => {
    for (const subject of [
      { type: "company", id: "00000000-0000-4000-8000-000000000000" },
      { type: "contact", id: other.id },
      { type: "company", domain: "unknown.example" },
    ]) {
      const res = await completeWith([finding("about.own"), finding("about.other", subject)]);
      expect(res.status).toBe(422);
    }
    expect(await kinds(company)).toEqual([]);
    expect(await kinds(other)).toEqual([]);
  });
});
