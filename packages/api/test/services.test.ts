import { beforeEach, describe, expect, test } from "bun:test";
import type { Service, ServicesBundle } from "@willy/shared";
import type { Db } from "../src/db/client";
import { services } from "../src/db/schema";
import { seedServices } from "../src/services/seed";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;

const json = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const svc = (slug: string, over: Partial<Service> = {}): Service => ({
  slug,
  name: `Service ${slug}`,
  pitch: "pitch",
  priceNotes: "",
  targetSignals: ["a"],
  disqualifiers: [],
  priorityWeight: 0.5,
  active: true,
  rules: [],
  llmThreshold: 25,
  ...over,
});

const bundle = (list: Service[], over: Record<string, unknown> = {}) => ({
  kind: "willy.services",
  version: 1,
  exportedAt: new Date().toISOString(),
  services: list,
  ...over,
});

const count = async () => (await db.select().from(services)).length;

beforeEach(async () => {
  ({ app, db } = await testApp());
});

describe("services", () => {
  test("seed creates the three services once", async () => {
    await seedServices(db);
    await seedServices(db);
    expect(await count()).toBe(3);
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.map((s) => s.slug)).toEqual([
      "production-readiness",
      "data-sovereignty",
      "own-your-stack",
    ]);
  });

  test("create, update and delete a service", async () => {
    const created = await json("POST", "/services", svc("alpha"));
    expect(created.status).toBe(201);
    expect((await json("POST", "/services", svc("alpha"))).status).toBe(409);

    const updated = await json("PUT", "/services/alpha", svc("alpha", { name: "Renamed" }));
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as Service).name).toBe("Renamed");
    expect((await json("PUT", "/services/alpha", svc("beta"))).status).toBe(400);
    expect((await json("PUT", "/services/nope", svc("nope"))).status).toBe(404);

    expect((await json("DELETE", "/services/alpha")).status).toBe(204);
    expect(await count()).toBe(0);
    expect((await json("DELETE", "/services/alpha")).status).toBe(404);
  });

  test("export then import into an empty db round-trips", async () => {
    await seedServices(db);
    const res = await json("GET", "/services/export");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="willy-services.json"',
    );
    const exported = (await res.json()) as ServicesBundle;
    expect(exported.kind).toBe("willy.services");

    ({ app, db } = await testApp());
    const imported = await json("POST", "/services/import", exported);
    expect(imported.status).toBe(200);
    expect(await imported.json()).toEqual({ created: 3, updated: 0 });
    const again = (await (await json("GET", "/services/export")).json()) as ServicesBundle;
    expect(again.services).toEqual(exported.services);
  });

  test("import is all-or-nothing", async () => {
    await json("POST", "/services", svc("keep"));
    const bad = [
      bundle([svc("new-one"), svc("Bad Slug")]),
      bundle([svc("dup-one"), svc("dup-one")]),
      bundle([svc("v-two")], { version: 3 }),
    ];
    for (const body of bad) {
      const res = await json("POST", "/services/import", body);
      expect(res.status).toBe(400);
      const err = (await res.json()) as { error: string; issues: unknown[] };
      expect(err.error).toBe("invalid_request");
      expect(err.issues.length).toBeGreaterThan(0);
    }
    expect(await count()).toBe(1);
  });

  test("import updates existing slugs and creates new ones", async () => {
    await json("POST", "/services", svc("one"));
    await json("POST", "/services", svc("two"));
    const res = await json(
      "POST",
      "/services/import",
      bundle([svc("one", { name: "One v2" }), svc("two", { name: "Two v2" }), svc("three")]),
    );
    expect(await res.json()).toEqual({ created: 1, updated: 2 });
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.find((s) => s.slug === "one")?.name).toBe("One v2");
    expect(list).toHaveLength(3);
  });
});
