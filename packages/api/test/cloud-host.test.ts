import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS } from "@willy/shared";
import { silentLogger } from "@willy/shared/log";
import { and, asc, eq } from "drizzle-orm";
import { mergeCloud } from "../src/cloud/match";
import { lockCompany } from "../src/companies/lock";
import type { Db } from "../src/db/client";
import {
  cloudRanges,
  companies,
  enrichSteps,
  issues,
  reevaluations,
  signals,
} from "../src/db/schema";
import { enqueueStep } from "../src/flows/enqueue";
import { type IssueRecorder, issueRecorder } from "../src/issues/record";
import type { AfterCommit } from "../src/jobs/after-commit";
import { ensureLead } from "../src/leads/lifecycle";
import { PASS_STEPS, reevaluateCompany } from "../src/reevaluation/pass";
import { createWorkerToken } from "../src/workers/tokens";
import { claimFor, completeJob, drainReevaluations, resetDb, testDb } from "./helpers";

let db: Db;
let workerId: string;
let recorder: IssueRecorder;
const t = new Date("2026-12-03T10:00:00.000Z");
const at = (seconds: number) => new Date(t.getTime() + seconds * 1_000);

type Address = { host: string; ip: string };
type Range = { provider: "aws" | "azure" | "gcp"; prefix: string; region: string; area: string };

const EU_CENTRAL: Range = {
  provider: "aws",
  prefix: "3.120.0.0/14",
  region: "eu-central-1",
  area: "EU",
};

async function createCompany(domain = "loman.example") {
  const [row] = await db.insert(companies).values({ domain, name: domain }).returning();
  if (!row) throw new Error("company not created");
  await db.transaction((tx) => ensureLead(tx, row.id, t));
  return row;
}

async function addRanges(...ranges: Range[]) {
  await db
    .insert(cloudRanges)
    .values(ranges.map((r) => ({ ...r, area: r.area as "EU", service: "AMAZON" })));
}

/** Enqueues, claims and completes one enrich_dns job of the domain at `now` with these addresses. */
async function landDns(domain: string, addresses: Address[], now: Date) {
  const [company] = await db.select().from(companies).where(eq(companies.domain, domain));
  if (!company) throw new Error(`no company ${domain}`);
  await db.transaction((tx) =>
    enqueueStep(tx, company, "enrich_dns", "enrich_dns", { domain }, now),
  );
  const [job] = await claimFor(db, workerId, [...JOBS.enrich_dns.requires], 1, 60, { now });
  if (!job) throw new Error("no enrich_dns job claimed");
  return completeJob(db, job, { signals: [], addresses }, { now });
}

const cloudSignals = (companyId: string) =>
  db
    .select({
      id: signals.id,
      key: signals.key,
      value: signals.value,
      url: signals.url,
      strength: signals.strength,
      evidence: signals.evidence,
      observedAt: signals.observedAt,
    })
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.step, "cloud")))
    .orderBy(asc(signals.key));

async function cloudStamp(companyId: string) {
  const [row] = await db
    .select({ at: enrichSteps.completedAt })
    .from(enrichSteps)
    .where(and(eq(enrichSteps.companyId, companyId), eq(enrichSteps.step, "cloud")));
  return row?.at;
}

const drain = (now: Date) => drainReevaluations(db, now, recorder);

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  workerId = (await createWorkerToken(db, "w1")).id;
  recorder = issueRecorder(db, silentLogger, () => t);
});

describe("cloud_host from the company's addresses", () => {
  test("an address in a range gives cloud_host with its region and area after the pass", async () => {
    await addRanges(EU_CENTRAL);
    const loman = await createCompany();

    expect(await landDns("loman.example", [{ host: "loman.example", ip: "3.120.4.5" }], t)).toBe(
      "ok",
    );
    expect(await cloudSignals(loman.id)).toEqual([]);
    await drain(at(1));

    expect(await cloudSignals(loman.id)).toEqual([
      {
        id: expect.any(String),
        key: "cloud_host:aws|eu-central-1|loman.example",
        value: { provider: "AWS", region: "eu-central-1", area: "EU", host: "loman.example" },
        url: "https://loman.example",
        strength: "strong",
        evidence: "A 3.120.x.x in AWS eu-central-1",
        observedAt: t,
      },
    ]);
    expect(await cloudStamp(loman.id)).toEqual(at(1));
  });

  test("in a nested pair the longest prefix wins and one signal results", async () => {
    await addRanges(EU_CENTRAL, {
      provider: "aws",
      prefix: "3.120.128.0/17",
      region: "eu-west-1",
      area: "EU",
    });
    const loman = await createCompany();

    await landDns("loman.example", [{ host: "www.loman.example", ip: "3.120.200.1" }], t);
    await drain(at(1));

    expect((await cloudSignals(loman.id)).map((s) => s.value)).toEqual([
      { provider: "AWS", region: "eu-west-1", area: "EU", host: "www.loman.example" },
    ]);
  });

  test("a GLOBAL range gives area edge with medium strength", async () => {
    await addRanges({ provider: "aws", prefix: "52.46.0.0/18", region: "GLOBAL", area: "edge" });
    const loman = await createCompany();

    await landDns("loman.example", [{ host: "loman.example", ip: "52.46.1.2" }], t);
    await drain(at(1));

    expect(await cloudSignals(loman.id)).toMatchObject([
      {
        value: { provider: "AWS", region: "GLOBAL", area: "edge", host: "loman.example" },
        strength: "medium",
      },
    ]);
  });

  test("two addresses of one host in one region give one signal", async () => {
    await addRanges(EU_CENTRAL, {
      provider: "aws",
      prefix: "2a05:d014::/36",
      region: "eu-central-1",
      area: "EU",
    });
    const loman = await createCompany();

    await landDns(
      "loman.example",
      [
        { host: "loman.example", ip: "3.120.9.9" },
        { host: "loman.example", ip: "2a05:d014:abc::1" },
        { host: "loman.example", ip: "3.121.0.1" },
      ],
      t,
    );
    await drain(at(1));

    expect((await cloudSignals(loman.id)).map((s) => s.key)).toEqual([
      "cloud_host:aws|eu-central-1|loman.example",
    ]);
  });

  test("a later dns landing without the address removes the signal", async () => {
    await addRanges(EU_CENTRAL);
    const loman = await createCompany();
    await landDns("loman.example", [{ host: "loman.example", ip: "3.120.4.5" }], t);
    await drain(at(1));

    await landDns("loman.example", [{ host: "loman.example", ip: "192.0.2.1" }], at(2));
    await drain(at(3));

    expect(await cloudSignals(loman.id)).toEqual([]);
    expect(await cloudStamp(loman.id)).toEqual(at(3));
  });

  test("a dns landing with the same addresses rewrites no cloud signal", async () => {
    await addRanges(EU_CENTRAL);
    const loman = await createCompany();
    const addresses = [{ host: "loman.example", ip: "3.120.4.5" }];
    await landDns("loman.example", addresses, t);
    await drain(at(1));
    const before = await cloudSignals(loman.id);

    await landDns("loman.example", addresses, at(2));
    await drain(at(3));

    expect(await cloudSignals(loman.id)).toEqual(before);
    expect(await cloudStamp(loman.id)).toEqual(at(3));
  });

  test("the cloud merge moves neither merge_seq nor last_enriched_at", async () => {
    await addRanges(EU_CENTRAL);
    const loman = await createCompany();
    await landDns("loman.example", [{ host: "loman.example", ip: "3.120.4.5" }], t);
    await db
      .update(companies)
      .set({ mergeSeq: 4, lastEnrichedAt: at(-60) })
      .where(eq(companies.id, loman.id));

    const changed = await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      return mergeCloud(tx, loman.id, at(1));
    });

    expect(changed).toBe(true);
    const [row] = await db.select().from(companies).where(eq(companies.id, loman.id));
    expect(row).toEqual(expect.objectContaining({ mergeSeq: 4, lastEnrichedAt: at(-60) }));
    expect(await cloudSignals(loman.id)).toHaveLength(1);
  });

  test("the evidence masks the address", async () => {
    await addRanges(
      { provider: "azure", prefix: "13.69.0.0/17", region: "westeurope", area: "EU" },
      { provider: "gcp", prefix: "2600:1900::/35", region: "us-central1", area: "US" },
    );
    const loman = await createCompany();

    await landDns(
      "loman.example",
      [
        { host: "loman.example", ip: "13.69.12.34" },
        { host: "www.loman.example", ip: "2600:1900:1000::7" },
      ],
      t,
    );
    await drain(at(1));

    expect((await cloudSignals(loman.id)).map((s) => s.evidence)).toEqual([
      "A 13.69.x.x in Azure westeurope",
      "AAAA 2600:1900:x:x:x:x:x:x in Google Cloud us-central1",
    ]);
  });
});

describe("the cloud merge in the pass", () => {
  test("a cloud merge that throws records an Issue and the pass still settles", async () => {
    await addRanges(EU_CENTRAL);
    const loman = await createCompany();
    await landDns("loman.example", [{ host: "loman.example", ip: "3.120.4.5" }], t);
    const committed: AfterCommit[] = [];
    const faulty = {
      ...PASS_STEPS,
      cloud: async () => {
        throw new Error("cloud merge broke");
      },
    };

    await db.transaction(async (tx) => {
      await lockCompany(tx, loman.id);
      await reevaluateCompany(
        tx,
        loman.id,
        at(1),
        { logger: silentLogger, issues: recorder, afterCommit: (work) => committed.push(work) },
        faulty,
      );
    });
    for (const work of committed) await work(db);

    expect(await db.select().from(issues)).toMatchObject([
      { kind: "merge_failed", detail: { domain: "loman.example", merge: "cloud" }, count: 1 },
    ]);
    expect(await cloudSignals(loman.id)).toEqual([]);
    const [mark] = await db
      .select()
      .from(reevaluations)
      .where(eq(reevaluations.companyId, loman.id));
    expect(mark).toMatchObject({ requested: 1, done: 1 });
  });
});
