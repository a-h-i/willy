import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { createSession } from "../src/auth/sessions";
import { attachments, companies, leadEntries } from "../src/db/schema";
import { objectKey } from "../src/entries/attachments";
import { testApp } from "./helpers";

describe("GET /metrics", () => {
  test("is 404 unless enabled", async () => {
    const { app } = await testApp();
    const res = await app.request("/metrics");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  test("when enabled it answers 200 as text/plain", async () => {
    const { app } = await testApp({ metrics: true });
    await app.request("/health");
    const res = await app.request("/metrics");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toStartWith("text/plain; version=0.0.4");
  });

  test("is refused for a host that is not allowed", async () => {
    const { app } = await testApp({ metrics: true });
    const res = await app.request("/metrics", { headers: { host: "evil.example" } });
    expect(res.status).toBe(403);
  });

  test("a history row with an unknown status does not break the scrape", async () => {
    const { app, db } = await testApp({ metrics: true });
    await db.execute(sql`
      WITH c AS (INSERT INTO companies (domain, name) VALUES ('loman.example', 'Loman Trading') RETURNING id)
      INSERT INTO lead_transitions (company_id, to_status, actor, at)
      SELECT id, 'retired', 'ghost', now() FROM c`);
    const res = await app.request("/metrics");
    expect(res.status).toBe(200);
  });

  test("the metrics route answers 200 while attachments exist in every state and a session is live", async () => {
    const setup = await testApp({ metrics: true });
    const { app, db } = setup;
    const now = new Date();
    const [company] = await db
      .insert(companies)
      .values({ domain: "loman.example", name: "Loman Trading" })
      .returning({ id: companies.id });
    if (!company) throw new Error("no company");
    const [entry] = await db
      .insert(leadEntries)
      .values({
        companyId: company.id,
        userId: setup.user.id,
        text: "Called Howard.",
        createdAt: now,
      })
      .returning({ id: leadEntries.id });
    await createSession(db, setup.user.id, now);
    const row = (entryId: string | null, deletedAt: Date | null) => {
      const id = randomUUID();
      return {
        id,
        companyId: company.id,
        entryId,
        uploadedBy: setup.user.id,
        objectKey: objectKey(company.id, id),
        filename: "pitch.pdf",
        contentType: "application/pdf",
        sizeBytes: 1,
        createdAt: now,
        deletedAt,
      };
    };
    await db
      .insert(attachments)
      .values([row(null, null), row(entry?.id ?? null, null), row(null, now)]);
    const res = await app.request("/metrics");
    expect(res.status).toBe(200);
  });
});
