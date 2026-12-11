import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import type { Db } from "../src/db/client";
import { evidence } from "../src/db/schema";
import { insertCompany } from "./engine-fixtures";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let company: EntityRef;

beforeEach(async () => {
  ({ app, db } = await testApp());
  company = await insertCompany(db);
});

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const add = (body: unknown) => send("POST", `/entities/company/${company.id}/evidence`, body);

describe("a person's finding", () => {
  test("with a null value is refused under value and nothing is stored", async () => {
    const res = await add({
      kind: "fact.team_size",
      value: null,
      source: { url: "https://a.example/" },
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: string[] }[] };
    expect(body.issues.map((i) => i.path.join("."))).toEqual(["value"]);
    expect(await db.select().from(evidence)).toHaveLength(0);
  });

  test("keeps a zero, an empty string and false", async () => {
    for (const value of [0, "", false]) {
      expect(
        (await add({ kind: "a.b", value, source: { url: "https://a.example/" } })).status,
      ).toBe(201);
    }
  });
});
