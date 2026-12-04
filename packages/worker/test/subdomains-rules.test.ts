import { beforeEach, describe, expect, test } from "bun:test";
import { JOBS, type Rule } from "@willy/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../api/src/db/client";
import { companies, jobs, ruleResults, services } from "../../api/src/db/schema";
import { enqueueStep } from "../../api/src/flows/enqueue";
import { seedServices, seedStarterRules } from "../../api/src/services/seed";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { claimFor, completeJob, drainReevaluations, resetDb, testDb } from "../../api/test/helpers";
import type { HostDeps } from "../src/plugins/enrich/common";
import { enrichSubdomainsWith } from "../src/plugins/enrich/subdomains";
import type { ToolRunner } from "../src/tools/ctx";

let db: Db;
const hostDeps = (): HostDeps => ({ tlsProbe: async () => [], eol: async () => undefined });
const now = new Date("2026-12-01T10:00:00.000Z");
const DOMAIN = "acme.example";

/** A runner where only app.acme.example resolves and answers from Vercel over TLS, sending only nosniff. */
const run: ToolRunner = async (cmd) => {
  const stdout =
    cmd === "dnsx"
      ? JSON.stringify({ host: `app.${DOMAIN}`, a: ["203.0.113.5"] })
      : cmd === "httpx"
        ? JSON.stringify({
            url: `https://app.${DOMAIN}`,
            status_code: 200,
            header: { x_vercel_id: "fra1::a", x_content_type_options: "nosniff" },
            tls: { tls_version: "tls13", not_after: "2027-06-01T00:00:00Z" },
          })
        : "";
  return { stdout, stderr: "", code: 0 };
};

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
});

describe("subdomains step to seeded rules", () => {
  test("a probed app host's hosting from the subdomains step scores the seeded managed-hosting rule", async () => {
    await seedServices(db);
    await seedStarterRules(db);
    const [acme] = await db.insert(companies).values({ domain: DOMAIN, name: "Acme" }).returning();
    if (!acme) throw new Error("company not created");
    const result = await enrichSubdomainsWith(hostDeps())(
      { domain: DOMAIN },
      { run, signal: new AbortController().signal, log: () => {} },
    );
    await db.transaction((tx) =>
      enqueueStep(tx, acme, "enrich_subdomains", "enrich_subdomains", { domain: DOMAIN }, now),
    );
    const workerId = (await createWorkerToken(db, "w1")).id;
    const [job] = await claimFor(db, workerId, [...JOBS.enrich_subdomains.requires], 1, 60, {
      now,
    });
    if (!job) throw new Error("subdomains step not claimed");
    expect(await completeJob(db, job, result, { now })).toBe("ok");
    await drainReevaluations(db, now);

    const [row] = await db
      .select({ matches: ruleResults.matches })
      .from(ruleResults)
      .innerJoin(services, eq(services.id, ruleResults.serviceId))
      .where(and(eq(ruleResults.companyId, acme.id), eq(services.slug, "own-your-stack")));
    expect(row?.matches.map((m) => m.ruleId)).toContain("managed-hosting");
    expect((await db.select().from(jobs).where(eq(jobs.id, job.id)))[0]?.status).toBe("done");
  });

  test("an app host's weak headers from the subdomains step score a weak-headers rule", async () => {
    await seedServices(db);
    const weakHeaders: Rule = {
      id: "weak-headers-app",
      label: "Weak headers on an app host",
      kind: "signal",
      filter: `s.type == "security_headers" && s.value.host.matches("^(app|dashboard|console|portal|my)[.][^.]+[.]") && s.value.score < 50`,
      test: { op: "exists" },
      effect: { points: 10 },
    };
    await db
      .update(services)
      .set({ rules: [weakHeaders] })
      .where(eq(services.slug, "own-your-stack"));
    const [acme] = await db.insert(companies).values({ domain: DOMAIN, name: "Acme" }).returning();
    if (!acme) throw new Error("company not created");
    const result = await enrichSubdomainsWith(hostDeps())(
      { domain: DOMAIN },
      { run, signal: new AbortController().signal, log: () => {} },
    );
    await db.transaction((tx) =>
      enqueueStep(tx, acme, "enrich_subdomains", "enrich_subdomains", { domain: DOMAIN }, now),
    );
    const workerId = (await createWorkerToken(db, "w1")).id;
    const [job] = await claimFor(db, workerId, [...JOBS.enrich_subdomains.requires], 1, 60, {
      now,
    });
    if (!job) throw new Error("subdomains step not claimed");
    expect(await completeJob(db, job, result, { now })).toBe("ok");
    await drainReevaluations(db, now);

    const [row] = await db
      .select({ matches: ruleResults.matches })
      .from(ruleResults)
      .innerJoin(services, eq(services.id, ruleResults.serviceId))
      .where(and(eq(ruleResults.companyId, acme.id), eq(services.slug, "own-your-stack")));
    const match = row?.matches.find((m) => m.ruleId === "weak-headers-app");
    expect(match?.signalKeys).toEqual([`security_headers:app.${DOMAIN}`]);
  });
});
