import { afterEach, describe, expect, jest, test } from "bun:test";
import { type SourceConfig, TENDER_SELECTION_DEFAULT } from "@willy/shared";
import { limitHost } from "../src/net/rate-limit";
import { discoverUkCf, discoverUkFts } from "../src/plugins/sources/uk-ocds";

const dir = `${import.meta.dir}/fixtures/sources`;
type Release = Record<string, unknown>;
interface Pack {
  releases: Release[];
  links: { next?: string };
}
const pack = async (name: string): Promise<Pack> => await Bun.file(`${dir}/${name}`).json();
const releases = async (name: string): Promise<Release[]> => (await pack(name)).releases;
const signal = new AbortController().signal;
const SINCE = "2026-11-26T00:00:00.000Z";
const config: SourceConfig<"uk_fts"> = TENDER_SELECTION_DEFAULT;
const FTS = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages";
const CF = "https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search";

type Step = Response | (() => Response);
/** A fetch answering each request in turn, recording the URLs. */
function sequence(steps: Step[], urls: string[] = []): typeof fetch {
  let i = 0;
  return (async (input: string | URL | Request) => {
    urls.push(String(input));
    const step = steps[i++];
    if (!step) throw new Error(`unexpected request ${i}`);
    return typeof step === "function" ? step() : step;
  }) as unknown as typeof fetch;
}
const page = (rs: Release[], next?: string) =>
  Response.json({ releases: rs, links: next ? { next } : {} });

const ctx = (stub: typeof fetch) => ({ signal, log: () => {}, fetch: stub, spacingMs: 0 });
const fts = (steps: Step[], cfg = config, urls: string[] = []) =>
  discoverUkFts(cfg, SINCE, ctx(sequence(steps, urls)));
const cf = (steps: Step[], cfg = config, urls: string[] = []) =>
  discoverUkCf(cfg, SINCE, ctx(sequence(steps, urls)));

/** Drops the fake-time rate-limit slots: a call far past them prunes every expired host entry. */
async function dropFakeSlots() {
  jest.setSystemTime(Date.now() + 365 * 86_400_000);
  const pruned = limitHost("slots.invalid", signal, 0);
  jest.advanceTimersByTime(0);
  await pruned;
}

afterEach(async () => {
  if (fakeDay > 0 && jest.isFakeTimers?.()) await dropFakeSlots();
  jest.useRealTimers();
});

let fakeDay = 0;
/** Fake timers on a later day than any slot the earlier tests left. */
function fakeTimers() {
  jest.useFakeTimers();
  jest.setSystemTime(Date.now() + ++fakeDay * 86_400_000);
}

/** Moves fake time forward in one-second steps, letting pending promises run between them. */
async function advance(ms: number) {
  const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((done) => setImmediate(done));
  };
  for (let left = ms; left > 0; left -= 1000) {
    await settle();
    jest.advanceTimersByTime(Math.min(left, 1000));
  }
  await settle();
}

describe("discoverUkFts", () => {
  test("an FTS award yields its buyer and suppliers with sites as candidates", async () => {
    const urls: string[] = [];
    const out = await fts([page(await releases("fts-award.json"))], config, urls);
    expect(urls[0]).toBe(`${FTS}?updatedFrom=2026-11-26T00:00:00&stages=tender,award&limit=100`);
    expect(out.candidates.map((c) => c.domain).sort()).toEqual([
      "culture-shift.co.uk",
      "newcastle.gov.uk",
      "shu.ac.uk",
      "softcat.com",
    ]);
    const shu = out.candidates.find((c) => c.domain === "shu.ac.uk");
    expect(shu).toMatchObject({
      name: "Sheffield Hallam University",
      url: "http://www.shu.ac.uk/",
      sourceUrl: "https://www.find-tender.service.gov.uk/Notice/114146-2026",
      facts: { country: "GB" },
    });
    expect(shu?.tenders).toEqual([
      {
        source: "uk_fts",
        noticeId: "114146-2026",
        role: "buyer",
        title: "2627-03-DTS-BS-RLD Report and Support Case Management System",
        buyer: "Sheffield Hallam University",
        url: "https://www.find-tender.service.gov.uk/Notice/114146-2026",
        publishedAt: "2026-12-02T14:00:45.000Z",
        cpv: ["72222300"],
        matchedBy: "code",
        noticeType: "award",
      },
    ]);
    const softcat = out.candidates.find((c) => c.domain === "softcat.com");
    expect(softcat?.tenders[0]).toMatchObject({ role: "winner", noticeType: "award" });
    expect(out.cursor).toBe("2026-12-02T14:00:45.000Z");
  });

  test("an FTS release with CPV only in items' additionalClassifications is selected", async () => {
    const out = await fts([page(await releases("fts-tender.json"))]);
    const haringey = out.candidates.find((c) => c.domain === "haringey.gov.uk");
    expect(haringey?.tenders[0]).toMatchObject({
      role: "buyer",
      noticeType: "tender",
      cpv: ["72222300"],
      valueAmount: 250000,
      currency: "GBP",
      deadline: "2027-01-11T23:59:59.000Z",
    });
    expect(out.candidates.map((c) => c.domain).sort()).toEqual(["haringey.gov.uk", "uclh.nhs.uk"]);
    expect(out.skipped).toMatchObject({ filtered: 0 });
  });

  test("a CPV matched by prefix passes; a keyword-only notice outside IT divisions is filtered", async () => {
    const [tender] = await releases("fts-tender.json");
    const withCpv = (id: string) => {
      const copy = structuredClone(tender) as Release;
      const items = (copy.tender as { items: { additionalClassifications: unknown[] }[] }).items;
      items[0] = { additionalClassifications: [{ scheme: "CPV", id }] } as never;
      return copy;
    };
    const cloud = withCpv("72310000");
    cloud.id = "1-2026";
    const prefix = withCpv("72314000");
    prefix.id = "2-2026";
    const outside = withCpv("77314000");
    outside.id = "3-2026";
    (outside.tender as { title: string }).title = "Cloud hosting for grounds";
    const out = await fts([page([cloud, prefix, outside])], { ...config, cpv: ["72310000"] });
    expect(out.candidates[0]?.tenders.map((t) => t.noticeId)).toEqual(["1-2026", "2-2026"]);
    expect(out.skipped).toMatchObject({ filtered: 1 });
  });

  test("pages follow the cursor until the last", async () => {
    const all = await releases("fts-tender.json");
    const urls: string[] = [];
    const out = await fts(
      [
        page(all.slice(0, 1), `${FTS}?cursor=abc&limit=100`),
        page(all.slice(1), `${FTS}?cursor=def&limit=100`),
        page([]),
      ],
      config,
      urls,
    );
    expect(urls).toHaveLength(3);
    expect(urls[1]).toBe(`${FTS}?cursor=abc&limit=100`);
    expect(urls[2]).toBe(`${FTS}?cursor=def&limit=100`);
    expect(out.cursor).toBe("2026-12-02T17:23:10.000Z");
  });

  test("a page of only releases not in the expected shape fails the run", async () => {
    await expect(fts([page([{ id: 7 }, { id: 8 }])])).rejects.toThrow("none in the expected shape");
  });

  test("a release not in the expected shape is counted as filtered and the others are read", async () => {
    const all = await releases("fts-tender.json");
    const base = await fts([page(all), page([])]);
    const out = await fts([page([...all, { id: 7 }]), page([])]);

    expect(out.candidates).toEqual(base.candidates);
    expect(out.skipped?.filtered).toBe((base.skipped?.filtered ?? 0) + 1);
  });

  test("a next link on another host is refused", async () => {
    await expect(
      fts([page(await releases("fts-tender.json"), "https://example.com/?cursor=abc")]),
    ).rejects.toThrow(/example\.com/);
  });

  test("a Retry-After over 120 s fails without retrying", async () => {
    const urls: string[] = [];
    await expect(
      fts([new Response("", { status: 429, headers: { "Retry-After": "121" } })], config, urls),
    ).rejects.toThrow(/429/);
    expect(urls).toHaveLength(1);
  });

  test("no contactPoint name, email or phone is in the output", async () => {
    const rs = await releases("fts-tender.json");
    const dirty = structuredClone(rs[0]) as { parties: Record<string, unknown>[] };
    dirty.parties[0] = {
      ...dirty.parties[0],
      contactPoint: { name: "Jane Doe", email: "jane@haringey.gov.uk", telephone: "0207 000 0000" },
    };
    const out = await fts([page([dirty])]);
    const text = JSON.stringify(out);
    for (const secret of ["Jane Doe", "jane@", "0207"]) expect(text).not.toContain(secret);
  });

  test("a party's country is its address country, GB when it has none", async () => {
    const [rel] = await releases("fts-tender.json");
    const copy = structuredClone(rel) as { parties: { address?: object }[] };
    copy.parties[0] = { ...copy.parties[0], address: { country: "IE" } };
    expect((await fts([page([copy as Release])])).candidates[0]?.facts).toEqual({ country: "IE" });
    copy.parties[0] = { ...copy.parties[0], address: {} };
    expect((await fts([page([copy as Release])])).candidates[0]?.facts).toEqual({ country: "GB" });
  });

  test("a contactPoint url is the website when details has none", async () => {
    const [rel] = await releases("fts-tender.json");
    const copy = structuredClone(rel) as { parties: { details: object; contactPoint: object }[] };
    copy.parties[0] = {
      ...copy.parties[0],
      details: {},
      contactPoint: { url: "https://haringey.gov.uk/", name: "Jane Doe" },
    } as never;
    const out = await fts([page([copy])]);
    expect(out.candidates[0]?.domain).toBe("haringey.gov.uk");
    expect(JSON.stringify(out)).not.toContain("Jane");
  });
});

describe("discoverUkCf", () => {
  test("CF buyers on suppliers.multiquote.com are shared_host", async () => {
    const urls: string[] = [];
    const out = await cf([page(await releases("cf-tender.json"))], config, urls);
    expect(urls[0]).toBe(`${CF}?publishedFrom=2026-11-26T00:00:00&stages=tender,award&limit=100`);
    expect(out.candidates).toEqual([]);
    expect(out.skipped).toEqual({ filtered: 2, no_domain: 0, shared_host: 0 });
    const keepAll = { ...config, cpv: ["77314000", "60000000"] };
    const kept = await cf([page(await releases("cf-tender.json"))], keepAll);
    expect(kept.skipped).toEqual({ filtered: 0, no_domain: 0, shared_host: 1 });
    expect(kept.candidates.map((c) => c.domain)).toEqual(["eastsussex.gov.uk"]);
    expect(kept.candidates[0]?.tenders[0]).toMatchObject({
      source: "uk_cf",
      url: "https://www.contractsfinder.service.gov.uk/Notice/0770345d-be99-427a-b55a-3865bf1c6d8a",
      cpv: ["60000000"],
    });
  });

  test("a CF award yields its buyer when it has a site; suppliers without a site are counted", async () => {
    const [first] = await releases("cf-award.json");
    const rel = structuredClone(first) as { parties: { details?: Record<string, unknown> }[] };
    rel.parties[0] = {
      ...rel.parties[0],
      details: { url: "https://www.northumbria.ac.uk" },
    } as never;
    const out = await cf([page([rel as Release])]);
    expect(out.candidates.map((c) => c.domain)).toEqual(["northumbria.ac.uk"]);
    expect(out.skipped).toMatchObject({ no_domain: 1 });
    expect(out.candidates[0]?.tenders[0]).toMatchObject({
      source: "uk_cf",
      role: "buyer",
      noticeType: "award",
      cpv: ["72590000"],
      valueAmount: 64484,
      url: "https://www.contractsfinder.service.gov.uk/Notice/a3d482a1-df38-4df7-85d1-c7cedc678c7e",
    });
  });
});

describe("rate-limit waits", () => {
  test("a 429 waits Retry-After and retries once", async () => {
    fakeTimers();
    const urls: string[] = [];
    const run = fts(
      [
        new Response("slow down", { status: 429, headers: { "Retry-After": "90" } }),
        page(await releases("fts-tender.json")),
      ],
      config,
      urls,
    );
    await advance(89_000);
    expect(urls).toHaveLength(1);
    await advance(5_000);
    expect((await run).candidates).toHaveLength(2);
    expect(urls).toHaveLength(2);
    expect(urls[1]).toBe(urls[0]);
  });

  test("a 503 without Retry-After waits 30 s and retries once", async () => {
    fakeTimers();
    const urls: string[] = [];
    const run = fts(
      [new Response("", { status: 503 }), page(await releases("fts-tender.json"))],
      config,
      urls,
    );
    await advance(25_000);
    expect(urls).toHaveLength(1);
    await advance(10_000);
    expect((await run).candidates).toHaveLength(2);
    expect(urls).toHaveLength(2);
  });

  test("a second 429 fails the run", async () => {
    fakeTimers();
    const limited = () => new Response("", { status: 429, headers: { "Retry-After": "1" } });
    const run = fts([limited, limited]);
    const failed = run.then(
      () => null,
      (err: Error) => err.message,
    );
    await advance(5_000);
    expect(await failed).toMatch(/429/);
  });

  test("a CF 403 waits 5 minutes before its one retry", async () => {
    fakeTimers();
    const urls: string[] = [];
    const run = cf(
      [new Response("", { status: 403 }), page(await releases("cf-award.json"))],
      config,
      urls,
    );
    await advance(299_000);
    expect(urls).toHaveLength(1);
    await advance(5_000);
    await run;
    expect(urls).toHaveLength(2);
  });

  test("a second CF 403 fails the run", async () => {
    fakeTimers();
    const run = cf([new Response("", { status: 403 }), new Response("", { status: 403 })]);
    const failed = run.then(
      () => null,
      (err: Error) => err.message,
    );
    await advance(305_000);
    expect(await failed).toMatch(/403/);
  });
});
