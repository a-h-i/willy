import { beforeEach, describe, expect, test } from "bun:test";
import type { Service, ServicesBundle } from "@willy/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { services } from "../src/db/schema";
import type { Actor } from "../src/offer/actor";
import {
  createServiceCommand,
  editService,
  type ServiceWrite,
  setServiceState,
} from "../src/services/commands";
import { importServices } from "../src/services/repo";
import { seedServices } from "../src/services/seed";
import { captureRefresh, heldTransaction, lockWaits, testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;
let db: Db;
let user: { id: string; name: string };
let signIn: Awaited<ReturnType<typeof testApp>>["signIn"];

const json = async (method: string, path: string, body?: unknown) =>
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
  active: true,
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

/** The who/via fields of a view last written by `by` through the web. */
const stampedBy = (by: { id: string; name: string }) => ({
  updatedAt: expect.stringMatching(/\.\d{3}Z$/),
  updatedBy: { id: by.id, name: by.name },
  updatedVia: "web",
});

/** PATCHes `body` with the service's current `updatedAt` as `basedOn`. */
async function edit(slug: string, body: Record<string, unknown>) {
  const [row] = await db.select().from(services).where(eq(services.slug, slug));
  const basedOn = (row?.updatedAt ?? new Date(0)).toISOString();
  return json("PATCH", `/services/${slug}`, { ...body, basedOn });
}

const setState = (slug: string, to: "active" | "inactive") =>
  json("POST", `/services/${slug}/state`, { to });

beforeEach(async () => {
  ({ app, db, user, signIn } = await testApp());
});

describe("services", () => {
  test("seed creates the three services once", async () => {
    await seedServices(db);
    await seedServices(db);
    expect(await count()).toBe(3);
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.map((s) => s.slug)).toEqual([
      "data-sovereignty",
      "own-your-stack",
      "production-readiness",
    ]);
  });

  test("create, update and delete a service", async () => {
    const created = await json("POST", "/services", svc("alpha"));
    expect(created.status).toBe(201);
    expect((await json("POST", "/services", svc("alpha"))).status).toBe(200);
    expect((await json("POST", "/services", svc("alpha", { pitch: "other" }))).status).toBe(409);

    const updated = await edit("alpha", { name: "Renamed" });
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as Service).name).toBe("Renamed");

    expect((await json("DELETE", "/services/alpha")).status).toBe(204);
    expect(await count()).toBe(0);
    expect((await json("DELETE", "/services/alpha")).status).toBe(404);
  });

  test("saving and importing reject blank and duplicate tags, and trim the rest", async () => {
    for (const bad of [{ targetSignals: ["a", " "] }, { disqualifiers: ["b", "b"] }]) {
      expect((await json("POST", "/services", svc("tagged", bad))).status).toBe(400);
      expect((await json("POST", "/services/import", bundle([svc("tagged", bad)]))).status).toBe(
        400,
      );
    }
    expect(await count()).toBe(0);

    const created = await json("POST", "/services", svc("tagged", { targetSignals: [" a "] }));
    expect(((await created.json()) as Service).targetSignals).toEqual(["a"]);
  });

  describe("service names are unique", () => {
    type Refusal = { error: string; issues: { path: (string | number)[]; message: string }[] };

    test("creating a name another service has, ignoring case and spaces, is refused under name and writes nothing", async () => {
      await json("POST", "/services", svc("phishing", { name: "Phishing simulation" }));

      const res = await json(
        "POST",
        "/services",
        svc("phishing-2", { name: "  phishing SIMULATION " }),
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as Refusal;
      expect(body.error).toBe("invalid_request");
      expect(body.issues).toEqual([
        { path: ["name"], message: expect.stringContaining("choose a new name") },
      ]);
      expect(await count()).toBe(1);
    });

    test("renaming to a name another service has is refused, and keeping its own name is not", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));
      await json("POST", "/services", svc("beta", { name: "Beta" }));

      const taken = await edit("beta", { name: "alpha " });
      const own = await edit("beta", { name: "BETA", pitch: "New pitch" });

      expect(taken.status).toBe(400);
      expect(((await taken.json()) as Refusal).issues[0]?.path).toEqual(["name"]);
      expect(own.status).toBe(200);
      const [row] = await db.select().from(services).where(eq(services.slug, "beta"));
      expect(row).toMatchObject({ name: "BETA", pitch: "New pitch" });
    });

    test("an import refuses a name another service has, or one repeated in the file, under that item's name, and writes nothing", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));

      const existing = await json(
        "POST",
        "/services/import",
        bundle([svc("beta", { name: "ALPHA " })], { version: 2 }),
      );
      const repeated = await json(
        "POST",
        "/services/import",
        bundle([svc("gamma", { name: "Gamma" }), svc("delta", { name: " gamma" })], { version: 2 }),
      );
      const sameSlug = await json(
        "POST",
        "/services/import",
        bundle([svc("alpha", { name: "alpha", pitch: "new" })], { version: 2 }),
      );

      expect(existing.status).toBe(400);
      expect(((await existing.json()) as Refusal).issues.map((i) => i.path)).toEqual([
        ["services", 0, "name"],
      ]);
      expect(repeated.status).toBe(400);
      expect(((await repeated.json()) as Refusal).issues.map((i) => i.path)).toEqual([
        ["services", 1, "name"],
      ]);
      expect(sameSlug.status).toBe(200);
      expect(await count()).toBe(1);
    });

    test("an edit of an activated service to a taken name reports the frozen name, an unknown slug not_found, a stale stamp changed_since", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));
      await json("POST", "/services", svc("beta", { name: "Beta" }));
      await setState("beta", "active");
      const [row] = await db.select().from(services).where(eq(services.slug, "beta"));
      const stamp = (row?.updatedAt ?? new Date(0)).toISOString();

      const frozen = await json("PATCH", "/services/beta", { name: "Alpha", basedOn: stamp });
      const missing = await json("PATCH", "/services/nope", { name: "Alpha", basedOn: stamp });
      const stale = await json("PATCH", "/services/alpha", {
        name: "Beta",
        basedOn: "2020-01-01T00:00:00.000Z",
      });

      expect(frozen.status).toBe(409);
      expect(((await frozen.json()) as { error: string }).error).toBe("service_frozen");
      expect(missing.status).toBe(404);
      expect(stale.status).toBe(409);
      expect(((await stale.json()) as { error: string }).error).toBe("changed_since");
    });

    test("a name another service had before it was renamed is free again", async () => {
      await json("POST", "/services", svc("alpha", { name: "Alpha" }));
      await edit("alpha", { name: "Alpha two" });

      const res = await json("POST", "/services", svc("beta", { name: "Alpha" }));

      expect(res.status).toBe(201);
    });
  });

  describe("PATCH /services/{slug}", () => {
    const STORED_BAD = { targetSignals: ["x".repeat(300), "dup", "dup"] };

    test("changes only the fields it sends", async () => {
      await json("POST", "/services", svc("alpha", { pitch: "keep me" }));

      const res = await edit("alpha", { name: "Renamed" });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ...svc("alpha", { name: "Renamed", pitch: "keep me", active: false }),
        activatedAt: null,
        ...stampedBy(user),
        profiles: [],
      });
    });

    test("activating or deactivating a service refreshes the lead lists once, a no-op change does not", async () => {
      await json("POST", "/services", svc("alpha"));
      const refresh = captureRefresh();
      try {
        expect((await setState("alpha", "active")).status).toBe(200);
        expect(
          refresh.messages.map((m) => m.subject).filter((s) => s === "refresh.leadLists"),
        ).toEqual(["refresh.leadLists"]);
        refresh.messages.length = 0;
        await setState("alpha", "active");
        expect(refresh.messages.map((m) => m.subject)).toEqual([]);
      } finally {
        refresh.restore();
      }
    });

    test("a service with stored tags that break the tag rules can still be toggled and have its price notes saved", async () => {
      await json("POST", "/services", svc("alpha"));
      await db.update(services).set(STORED_BAD).where(eq(services.slug, "alpha"));

      const toggled = await setState("alpha", "inactive");
      const weighted = await edit("alpha", { priceNotes: "From 9k" });

      expect(toggled.status).toBe(200);
      expect(weighted.status).toBe(200);
      const [row] = await db.select().from(services).where(eq(services.slug, "alpha"));
      expect(row).toMatchObject({ active: false, priceNotes: "From 9k", ...STORED_BAD });
    });

    test("the tag rules still apply to tags it sends, and a rules field is refused", async () => {
      await json("POST", "/services", svc("alpha"));

      expect((await edit("alpha", { targetSignals: ["a", "a"] })).status).toBe(400);
      expect((await edit("alpha", { rules: [] })).status).toBe(400);
      expect((await edit("alpha", { slug: "beta" })).status).toBe(400);
      expect((await setState("nope", "inactive")).status).toBe(404);
    });
  });

  test("export then import into an empty db round-trips", async () => {
    await seedServices(db);
    const res = await json("GET", "/services/export");
    expect(res.headers.get("content-disposition")).toBe(
      'attachment; filename="willy-services.json"',
    );
    const exported = (await res.json()) as ServicesBundle;
    expect(exported.kind).toBe("willy.services");

    ({ app, db, user } = await testApp());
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

  test("export writes bundle version 2; an older bundle whose services carry rules and a threshold imports without them", async () => {
    await json("POST", "/services", svc("one"));
    const exported = (await (await json("GET", "/services/export")).json()) as ServicesBundle;
    expect(exported.version).toBe(2);

    const old = bundle([], {
      services: [
        { ...svc("one", { name: "One v1" }), rules: [{ id: "mx-google" }], llmThreshold: 40 },
        { ...svc("fresh"), rules: [], llmThreshold: 25 },
      ],
    });
    const res = await json("POST", "/services/import", old);
    expect(await res.json()).toEqual({ created: 1, updated: 1 });
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.find((s) => s.slug === "one")).toEqual(
      expect.not.objectContaining({ rules: expect.anything() }),
    );
    expect(list.find((s) => s.slug === "one")?.name).toBe("One v1");
  });

  test("a bundle whose services still carry a priority weight imports", async () => {
    const res = await json(
      "POST",
      "/services/import",
      bundle([], { version: 2, services: [{ ...svc("weighted"), priorityWeight: 0.3 }] }),
    );

    expect(await res.json()).toEqual({ created: 1, updated: 0 });
    const list = (await (await json("GET", "/services")).json()) as Service[];
    expect(list.map((s) => s.slug)).toEqual(["weighted"]);
    expect(list[0]).toEqual(expect.not.objectContaining({ priorityWeight: expect.anything() }));
  });
});

describe("service lifecycle", () => {
  type View = Service & { activatedAt: string | null };
  const view = async (res: Response) => (await res.json()) as View;
  const stored = async (slug: string) =>
    (await db.select().from(services).where(eq(services.slug, slug)))[0];

  test("a new service is inactive whatever it is sent", async () => {
    const res = await json("POST", "/services", svc("alpha", { active: true }));

    expect(res.status).toBe(201);
    expect(await view(res)).toMatchObject({ active: false, activatedAt: null });
    expect(await stored("alpha")).toMatchObject({ active: false, activatedAt: null });
  });

  test("an unactivated service is fully editable and can be deleted", async () => {
    await json("POST", "/services", svc("alpha"));

    const edited = await edit("alpha", {
      name: "Renamed",
      pitch: "New pitch",
      targetSignals: ["b", "c"],
      disqualifiers: ["d"],
    });
    expect(edited.status).toBe(200);
    expect(await view(edited)).toMatchObject({
      name: "Renamed",
      pitch: "New pitch",
      targetSignals: ["b", "c"],
      disqualifiers: ["d"],
      activatedAt: null,
    });

    expect((await json("DELETE", "/services/alpha")).status).toBe(204);
    expect(await count()).toBe(0);
  });

  test("activating sets activatedAt once and deactivating keeps it", async () => {
    await json("POST", "/services", svc("alpha"));

    const first = await view(await setState("alpha", "active"));
    expect(first.active).toBe(true);
    expect(first.activatedAt).not.toBeNull();
    const off = await view(await setState("alpha", "inactive"));
    const again = await view(await setState("alpha", "active"));

    expect(off).toMatchObject({ active: false, activatedAt: first.activatedAt });
    expect(again).toMatchObject({ active: true, activatedAt: first.activatedAt });
  });

  test("after activation a changed pitch is refused with 409 naming pitch, and price notes and active still save", async () => {
    await json("POST", "/services", svc("alpha"));
    await setState("alpha", "active");

    const refused = await edit("alpha", { pitch: "Changed", priceNotes: "x" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "service_frozen", fields: ["pitch"] });
    expect(await stored("alpha")).toMatchObject({ pitch: "pitch", priceNotes: "" });

    const saved = await edit("alpha", {
      priceNotes: "From €900",
    });
    expect(saved.status).toBe(200);
    expect((await setState("alpha", "inactive")).status).toBe(200);
    expect(await view(saved)).toMatchObject({
      priceNotes: "From €900",
      pitch: "pitch",
    });
    expect(await stored("alpha")).toMatchObject({ active: false });
    expect((await edit("nope", { pitch: "x" })).status).toBe(404);
  });

  test("a frozen field re-posted with its stored value is accepted and a reordered targetSignals is refused", async () => {
    await json("POST", "/services", svc("alpha", { targetSignals: ["a", "b"], disqualifiers: [] }));
    await setState("alpha", "active");

    const same = await edit("alpha", {
      ...svc("alpha", { targetSignals: ["a", "b"], name: " Service alpha " }),
      slug: undefined,
      active: undefined,
      priceNotes: "Saved",
    });
    expect(same.status).toBe(200);
    expect((await view(same)).priceNotes).toBe("Saved");

    const reordered = await edit("alpha", {
      targetSignals: ["b", "a"],
      disqualifiers: [],
      name: "Other",
    });
    expect(reordered.status).toBe(409);
    expect(await reordered.json()).toEqual({
      error: "service_frozen",
      fields: ["name", "targetSignals"],
    });
    expect((await stored("alpha"))?.targetSignals).toEqual(["a", "b"]);
  });

  test("deleting an activated service is 409 and it stays", async () => {
    await json("POST", "/services", svc("alpha"));
    await setState("alpha", "active");
    await setState("alpha", "inactive");

    const res = await json("DELETE", "/services/alpha");

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "service_activated" });
    expect(await count()).toBe(1);
  });

  test("a text PATCH racing an activation never changes frozen text", async () => {
    for (let round = 0; round < 20; round++) {
      const slug = `race-${round}`;
      await json("POST", "/services", svc(slug, { pitch: "old" }));

      const [text, activation] = await Promise.all([
        edit(slug, { pitch: "new" }),
        setState(slug, "active"),
      ]);

      expect(activation.status).toBe(200);
      const row = await stored(slug);
      expect(row?.activatedAt).not.toBeNull();
      if (text.status === 200) {
        expect((await view(text)).activatedAt).toBeNull();
        expect(row?.pitch).toBe("new");
      } else {
        expect(text.status).toBe(409);
        expect(row?.pitch).toBe("old");
      }
    }
  });

  test("a text PATCH waiting on an uncommitted activation is refused once it commits", async () => {
    await json("POST", "/services", svc("alpha", { pitch: "old" }));
    const gate = await heldTransaction(db, (tx) =>
      tx
        .update(services)
        .set({ active: true, activatedAt: new Date() })
        .where(eq(services.slug, "alpha")),
    );

    try {
      const text = edit("alpha", { pitch: "new" });
      await lockWaits(db, 1, text);
      gate.release();
      await gate.done;

      expect((await text).status).toBe(409);
      expect((await stored("alpha"))?.pitch).toBe("old");
    } finally {
      gate.release();
    }
  });

  test("an import racing the creation and activation of a slug it sends keeps that slug's frozen text", async () => {
    const gate = await heldTransaction(db, (tx) =>
      tx.insert(services).values({ ...svc("late", { pitch: "old" }), activatedAt: new Date() }),
    );

    try {
      const importing = json(
        "POST",
        "/services/import",
        bundle([svc("late", { pitch: "new" }), svc("other")], { version: 2 }),
      );
      await lockWaits(db, 1, importing);
      gate.release();
      await gate.done;

      const res = await importing;
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: "service_frozen",
        services: [{ slug: "late", fields: ["pitch"] }],
      });
      expect(await stored("late")).toMatchObject({ pitch: "old" });
      expect(await count()).toBe(1);
    } finally {
      gate.release();
    }
  });

  test("two imports creating the same slugs in opposite orders both finish", async () => {
    const gate = await heldTransaction(db, (tx) => tx.insert(services).values(svc("beta")));

    try {
      const first = json(
        "POST",
        "/services/import",
        bundle([svc("alpha"), svc("beta"), svc("gamma")], { version: 2 }),
      );
      await lockWaits(db, 1, first);
      const second = json(
        "POST",
        "/services/import",
        bundle([svc("gamma"), svc("alpha")], { version: 2 }),
      );
      await lockWaits(db, 2, second);
      gate.release();
      await gate.done;

      expect((await first).status).toBe(200);
      expect((await second).status).toBe(200);
      expect(await count()).toBe(3);
    } finally {
      gate.release();
    }
  });

  test("an import that changes a frozen field of an activated slug is refused whole, naming slug and fields, and writes nothing", async () => {
    await json("POST", "/services", svc("alpha"));
    await setState("alpha", "active");
    await json("POST", "/services", svc("beta"));
    const before = await db.select().from(services);

    const res = await json(
      "POST",
      "/services/import",
      bundle(
        [
          svc("beta", { name: "Beta v2" }),
          svc("alpha", { pitch: "Changed", disqualifiers: ["x"], priceNotes: "fine" }),
          svc("gamma"),
        ],
        { version: 2 },
      ),
    );

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "service_frozen",
      services: [{ slug: "alpha", fields: ["pitch", "disqualifiers"] }],
    });
    expect(await db.select().from(services)).toEqual(before);
  });

  test("an import updates an unactivated service freely", async () => {
    await json("POST", "/services", svc("alpha"));

    const res = await json(
      "POST",
      "/services/import",
      bundle([svc("alpha", { name: "Alpha v2", pitch: "New", active: false })], { version: 2 }),
    );

    expect(await res.json()).toEqual({ created: 0, updated: 1 });
    expect(await stored("alpha")).toMatchObject({
      name: "Alpha v2",
      pitch: "New",
      active: false,
      activatedAt: null,
    });
  });

  test("an import activating an unactivated service freezes it", async () => {
    await json("POST", "/services", svc("alpha"));

    await json("POST", "/services/import", bundle([svc("alpha", { active: true })]));

    expect((await stored("alpha"))?.activatedAt).not.toBeNull();
    expect((await edit("alpha", { pitch: "Changed" })).status).toBe(409);
  });

  test("an import creates a new slug sent active as activated", async () => {
    const res = await json(
      "POST",
      "/services/import",
      bundle([svc("fresh"), svc("idle", { active: false })]),
    );

    expect(await res.json()).toEqual({ created: 2, updated: 0 });
    expect((await stored("fresh"))?.activatedAt).not.toBeNull();
    expect((await stored("idle"))?.activatedAt).toBeNull();
    const list = (await (await json("GET", "/services")).json()) as View[];
    expect(list.find((s) => s.slug === "fresh")?.activatedAt).toEqual(expect.any(String));
  });
});

describe("offer edits", () => {
  const T0 = new Date("2026-12-03T09:00:00.000Z");
  const T1 = new Date("2026-12-03T10:00:00.123Z");
  const T2 = new Date("2026-12-03T11:00:00.456Z");
  const web = (): Actor => ({ userId: user.id, via: "web" });
  const { slug: _, active: __, ...ALPHA } = svc("alpha");
  const create = (actor = web(), now = T0) =>
    createServiceCommand(db, { slug: "alpha", ...ALPHA }, actor, now);
  const stored = async () =>
    (await db.select().from(services).where(eq(services.slug, "alpha")))[0];

  /** The service a write answered with; fails the test on a refusal. */
  function serviceOf(out: ServiceWrite) {
    if (!("ok" in out)) throw new Error(`refused: ${out.error}`);
    return out.service;
  }

  /** A second team member writing through their own agent. */
  async function agent() {
    const other = await signIn("Biff Loman", "biff@loman.example");
    return { user: other.user, actor: { userId: other.user.id, via: "claude-desktop" } };
  }

  test("an edit with the current updatedAt saves and returns a new updatedAt with millisecond precision", async () => {
    await json("POST", "/services", svc("alpha"));
    await db.update(services).set({ updatedAt: T0 });

    const res = await json("PATCH", "/services/alpha", {
      pitch: "New pitch",
      basedOn: T0.toISOString(),
    });

    expect(res.status).toBe(200);
    const view = (await res.json()) as { pitch: string; updatedAt: string };
    expect(view.pitch).toBe("New pitch");
    expect(view.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(view.updatedAt).not.toBe(T0.toISOString());
    expect((await stored())?.updatedAt.toISOString()).toBe(view.updatedAt);
  });

  test("an edit based on an older stamp is changed_since naming who, when and via", async () => {
    await create();
    const biff = await agent();
    serviceOf(
      await editService(db, "alpha", { pitch: "Biff's" }, T0.toISOString(), biff.actor, T1),
    );

    const res = await json("PATCH", "/services/alpha", {
      pitch: "Linda's",
      basedOn: T0.toISOString(),
    });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: "changed_since",
      by: { id: biff.user.id, name: "Biff Loman" },
      at: T1.toISOString(),
      via: "claude-desktop",
    });
    expect((await stored())?.pitch).toBe("Biff's");
  });

  test("an edit based on a stamp a state change moved is changed_since", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));

    const out = await editService(
      db,
      "alpha",
      { priceNotes: "From 9k" },
      T0.toISOString(),
      web(),
      T2,
    );

    expect(out).toEqual({
      error: "changed_since",
      by: { id: user.id, name: user.name },
      at: T1.toISOString(),
      via: "web",
    });
    expect((await stored())?.priceNotes).toBe(ALPHA.priceNotes);
  });

  test("re-sending the stored values with an old basedOn is unchanged", async () => {
    await create();
    serviceOf(await editService(db, "alpha", { pitch: "New" }, T0.toISOString(), web(), T1));

    const out = await editService(db, "alpha", { pitch: "New" }, T0.toISOString(), web(), T2);

    expect(out).toMatchObject({ ok: true, unchanged: true });
    expect(serviceOf(out).updatedAt).toBe(T1.toISOString());
  });

  test("saving the stored values with the current basedOn is unchanged and keeps updatedAt", async () => {
    await create();

    const out = await editService(
      db,
      "alpha",
      {
        name: ALPHA.name,
        pitch: ALPHA.pitch,
        targetSignals: ALPHA.targetSignals,
      },
      T0.toISOString(),
      web(),
      T1,
    );

    expect(out).toMatchObject({ ok: true, unchanged: true });
    expect(serviceOf(out).updatedAt).toBe(T0.toISOString());
    expect((await stored())?.updatedAt).toEqual(T0);
  });

  test("a frozen field change on an activated service with the current stamp is service_frozen", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));

    const out = await editService(
      db,
      "alpha",
      { pitch: "Changed", priceNotes: "x" },
      T1.toISOString(),
      web(),
      T2,
    );

    expect(out).toEqual({ error: "service_frozen", fields: ["pitch"] });
    expect(await stored()).toMatchObject({ pitch: "pitch", priceNotes: "" });
  });

  test("a row from before 7a reports changed_since with by null", async () => {
    await create();
    await db
      .update(services)
      .set({ updatedAt: T1, updatedBy: null, updatedVia: null })
      .where(eq(services.slug, "alpha"));

    const out = await editService(db, "alpha", { pitch: "New" }, T0.toISOString(), web(), T2);

    expect(out).toEqual({ error: "changed_since", by: null, at: T1.toISOString(), via: null });
  });

  test("activating twice answers unchanged the second time", async () => {
    await create();

    const first = await setServiceState(db, "alpha", "active", web(), T1);
    const second = await setServiceState(db, "alpha", "active", web(), T2);

    expect(first).toMatchObject({ ok: true, unchanged: false });
    expect(second).toMatchObject({ ok: true, unchanged: true });
    expect(await stored()).toMatchObject({ activatedAt: T1, updatedAt: T1 });
  });

  test("deleting a missing slug through the command is ok and unchanged", async () => {
    expect(await setServiceState(db, "nope", "deleted", web(), T1)).toEqual({
      ok: true,
      unchanged: true,
      name: null,
      state: "deleted",
      service: null,
    });
    expect((await json("DELETE", "/services/nope")).status).toBe(404);
  });

  test("creating a slug that exists with the same fields is unchanged, with other fields slug_taken", async () => {
    serviceOf(await create());

    const again = await create(web(), T1);
    const other = await createServiceCommand(
      db,
      { slug: "alpha", ...ALPHA, pitch: "Other" },
      web(),
      T1,
    );

    expect(again).toMatchObject({ ok: true, unchanged: true });
    expect(serviceOf(again).updatedAt).toBe(T0.toISOString());
    expect(other).toEqual({ error: "slug_taken" });
    expect(await count()).toBe(1);
  });

  test("every write records updated_by and updated_via", async () => {
    const biff = await agent();
    const who = async () => {
      const row = await stored();
      return { by: row?.updatedBy, via: row?.updatedVia };
    };

    serviceOf(await create(biff.actor));
    expect(await who()).toEqual({ by: biff.user.id, via: "claude-desktop" });

    await edit("alpha", { pitch: "Web" });
    expect(await who()).toEqual({ by: user.id, via: "web" });

    serviceOf(await setServiceState(db, "alpha", "active", biff.actor, T1));
    expect(await who()).toEqual({ by: biff.user.id, via: "claude-desktop" });

    await setState("alpha", "inactive");
    expect(await who()).toEqual({ by: user.id, via: "web" });

    await importServices(db, [svc("alpha", { priceNotes: "x", pitch: "Web" })], biff.actor, T2);
    expect(await who()).toEqual({ by: biff.user.id, via: "claude-desktop" });

    await json(
      "POST",
      "/services/import",
      bundle([svc("alpha", { priceNotes: "y", pitch: "Web" })], { version: 2 }),
    );
    expect(await who()).toEqual({ by: user.id, via: "web" });
    const [listed] = (await (await json("GET", "/services")).json()) as {
      updatedBy: unknown;
      updatedVia: unknown;
    }[];
    expect(listed).toMatchObject({
      updatedBy: { id: user.id, name: user.name },
      updatedVia: "web",
    });
  });

  test("two edits from one basedOn at once: one saves, the other is changed_since", async () => {
    await create();

    const gate = await heldTransaction(db, (tx) =>
      tx.select().from(services).where(eq(services.slug, "alpha")).for("update"),
    );
    let outcomes: ServiceWrite[];
    try {
      const both = Promise.all([
        editService(db, "alpha", { pitch: "Linda's" }, T0.toISOString(), web(), T1),
        editService(db, "alpha", { pitch: "Biff's" }, T0.toISOString(), web(), T2),
      ]);
      await lockWaits(db, 2, both);
      gate.release();
      await gate.done;
      outcomes = await both;
    } finally {
      gate.release();
    }

    const saved = outcomes.filter((o) => "ok" in o);
    const refused = outcomes.filter((o) => "error" in o);
    expect(saved).toHaveLength(1);
    expect(refused).toMatchObject([{ error: "changed_since" }]);
    expect((await stored())?.pitch).toBe(serviceOf(saved[0] as ServiceWrite).pitch);
  });

  test("an activated service saves a price change sent with its frozen fields unchanged", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));

    const out = await editService(
      db,
      "alpha",
      { name: ALPHA.name, pitch: ALPHA.pitch, priceNotes: "From 2k" },
      T1.toISOString(),
      web(),
      T2,
    );

    expect(out).toMatchObject({ ok: true, unchanged: false, service: { priceNotes: "From 2k" } });
  });

  test("an identical re-import keeps each service's stamp", async () => {
    await create();
    serviceOf(await setServiceState(db, "alpha", "active", web(), T1));
    const biff = await agent();

    await importServices(db, [svc("alpha")], biff.actor, T2);

    expect(await stored()).toMatchObject({ updatedAt: T1, updatedBy: user.id, updatedVia: "web" });
    await importServices(db, [svc("alpha", { priceNotes: "x" })], biff.actor, T2);
    expect(await stored()).toMatchObject({ updatedAt: T2, updatedBy: biff.user.id });
  });

  test("PATCH without basedOn is 400", async () => {
    await create();

    const res = await json("PATCH", "/services/alpha", { pitch: "New" });

    expect(res.status).toBe(400);
    expect((await stored())?.pitch).toBe("pitch");
  });

  test("an exported bundle carries only service fields and imports unchanged", async () => {
    await create();
    await setState("alpha", "active");
    const before = await stored();

    const exported = (await (await json("GET", "/services/export")).json()) as ServicesBundle;
    expect(Object.keys(exported.services[0] ?? {}).sort()).toEqual(
      Object.keys(svc("alpha")).sort(),
    );
    const res = await json("POST", "/services/import", exported);

    expect(await res.json()).toEqual({ created: 0, updated: 1 });
    const { updatedAt: _a, ...after } = (await stored()) ?? {};
    const { updatedAt: _b, ...kept } = before ?? {};
    expect(after).toEqual(kept);
  });
});
