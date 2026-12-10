import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { evidence } from "../src/db/schema";
import { insertCompany } from "./engine-fixtures";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let userId: string;
let company: EntityRef;

beforeEach(async () => {
  ({
    app,
    db,
    user: { id: userId },
  } = await testApp());
  company = await insertCompany(db);
});

const missing = "00000000-0000-4000-8000-000000000000";

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function stepFinding(kind: string, value: unknown, seenAt: string): Promise<string> {
  const [row] = await db
    .insert(evidence)
    .values({
      entityType: company.type,
      entityId: company.id,
      kind,
      value: value as never,
      sourceUrl: "https://acme.example/",
      seenAt: new Date(seenAt),
      sourceKind: "step",
    })
    .returning({ id: evidence.id });
  if (!row) throw new Error("no row");
  return row.id;
}

const userFinding = (kind: string, value: unknown, extra: object = {}) =>
  send("POST", `/entities/company/${company.id}/evidence`, {
    kind,
    value,
    source: { url: "https://acme.example/about", ...extra },
  });

interface View {
  entity: EntityRef;
  findings: Record<string, { evidenceId: string; value: unknown; sourceKind: string }>;
}
const view = async (): Promise<View> => {
  const res = await send("GET", `/entities/company/${company.id}/view`);
  expect(res.status).toBe(200);
  return (await res.json()) as View;
};

describe("the entity view", () => {
  test("holds the latest finding of each kind", async () => {
    await stepFinding("company.size", 10, "2026-11-01T00:00:00Z");
    await stepFinding("company.size", 20, "2026-12-01T00:00:00Z");
    await stepFinding("company.name", "Acme", "2026-10-01T00:00:00Z");
    const { entity, findings } = await view();
    expect(entity).toEqual(company);
    expect(findings["company.size"]?.value).toBe(20);
    expect(findings["company.name"]?.value).toBe("Acme");
  });

  test("a person's finding beats a newer step finding and a flag drops it until unflagged", async () => {
    await stepFinding("company.size", 10, "2026-11-01T00:00:00Z");
    await stepFinding("company.size", 99, "2026-12-09T00:00:00Z");
    const created = await userFinding("company.size", 42, { quote: "about 42 people" });
    expect(created.status).toBe(201);
    const { evidenceId } = (await created.json()) as { evidenceId: string };
    expect((await view()).findings["company.size"]).toMatchObject({
      evidenceId,
      value: 42,
      sourceKind: "user",
      source: { url: "https://acme.example/about", quote: "about 42 people" },
    });
    const [row] = await db.select().from(evidence).where(eq(evidence.id, evidenceId));
    expect(row).toMatchObject({ userId, sourceKind: "user", runId: null, nodeId: null });

    expect((await send("PUT", `/evidence/${evidenceId}/flag`)).status).toBe(204);
    expect((await view()).findings["company.size"]?.value).toBe(99);
    expect((await send("DELETE", `/evidence/${evidenceId}/flag`)).status).toBe(204);
    expect((await view()).findings["company.size"]?.value).toBe(42);
  });
});

describe("refusals", () => {
  test("an unknown company is 404 and another entity type is 400", async () => {
    expect((await send("GET", `/entities/company/${missing}/view`)).status).toBe(404);
    const post = await send("POST", `/entities/company/${missing}/evidence`, {
      kind: "company.size",
      value: 1,
      source: { url: "https://acme.example/" },
    });
    expect(post.status).toBe(404);
    expect((await send("GET", `/entities/lead/${company.id}/view`)).status).toBe(400);
  });

  test("a finding without a usable URL or kind is refused with issues under its fields", async () => {
    const res = await userFinding("Company Size", 1, { url: "not a url" });
    expect(res.status).toBe(400);
    const { issues } = (await res.json()) as { issues: { path: (string | number)[] }[] };
    expect(issues.map((i) => i.path.join(".")).sort()).toEqual(["kind", "source.url"]);
    expect(await db.select().from(evidence)).toEqual([]);
  });

  test("a value with a NUL is refused and a missing value is too", async () => {
    const nul = await userFinding("company.name", "a\u0000b");
    expect(nul.status).toBe(400);
    const none = await send("POST", `/entities/company/${company.id}/evidence`, {
      kind: "company.name",
      source: { url: "https://acme.example/" },
    });
    expect(none.status).toBe(400);
  });

  test("flagging unknown evidence is 404", async () => {
    expect((await send("PUT", `/evidence/${missing}/flag`)).status).toBe(404);
    expect((await send("DELETE", `/evidence/${missing}/flag`)).status).toBe(404);
  });
});
