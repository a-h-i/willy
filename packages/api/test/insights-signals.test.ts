import { beforeEach, describe, expect, test } from "bun:test";
import type { InsightsPeriod, SignalRow, SignalsSection } from "@willy/shared";
import type { Db } from "../src/db/client";
import { readSignals } from "../src/insights/signals";
import { resetDb, testDb } from "./helpers";
import {
  move,
  type SeedSignal,
  seedFirstSeen,
  seedLead,
  seedService,
  seedSignal,
} from "./insights-fixtures";

const NOW = new Date("2026-12-20T12:00:00Z");
const DAY_MS = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

let db: Db;
let a: string;
let b: string;
let seq = 0;

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  a = await seedService(db, "audit", "Audit");
  b = await seedService(db, "build", "Build");
});

const FACTS = { provider: "wikidata" as const, sources: ["https://wikidata.example/"] };
const AWS: SeedSignal = { type: "hosting", value: { provider: "AWS", host: "acme.example" } };
const FASTLY: SeedSignal = { type: "cdn", value: { provider: "Fastly" } };
const team = (count: number): SeedSignal => ({ type: "team_size", value: { count, ...FACTS } });
const page = (kind: "security" | "about" | "team"): SeedSignal => ({
  type: "page",
  value: { kind },
});
const post = (role: "founder" | "cto"): SeedSignal => ({
  type: "post",
  value: { platform: "blog", title: "Why we moved", author: "Happy Loman", role },
});
const job = (title: string, keywords: string[]): SeedSignal => ({
  type: "job_post",
  value: { board: "ashby", title, keywords },
});

const lead = () => seedLead(db, { domain: `lead-${++seq}.example`, admittedAt: ago(60) });

/** A lead contacted 10 days ago pitched `pitched`, with `evidence` first seen 20 days ago. */
async function contacted(evidence: SeedSignal[], pitched: string[] = [a]): Promise<string> {
  const id = await lead();
  await move(db, id, "contacted", ago(10), { services: pitched });
  for (const s of evidence) await seedSignal(db, id, s, ago(20));
  return id;
}

async function times<T>(n: number, make: () => Promise<T>): Promise<T[]> {
  const made: T[] = [];
  for (let i = 0; i < n; i++) made.push(await make());
  return made;
}

const section = (service: string | null = null, period: InsightsPeriod = "90d") =>
  readSignals(db, period, service, NOW);

const leadsBy = (s: SignalsSection) => Object.fromEntries(s.rows.map((r) => [r.feature, r.leads]));

async function row(feature: string, service: string | null = null): Promise<SignalRow> {
  const found = (await section(service)).rows.find((r) => r.feature === feature);
  if (!found) throw new Error(`no row for ${feature}`);
  return found;
}

const counts = (r: SignalRow) => ({
  leads: r.leads,
  replied: r.replied,
  won: r.won,
  leadsWithout: r.leadsWithout,
  repliedWithout: r.repliedWithout,
  wonWithout: r.wonWithout,
});

describe("readSignals", () => {
  test("a feature appears once at least three base leads have it", async () => {
    await times(2, () => contacted([AWS]));
    expect((await section()).rows).toEqual([]);
    await contacted([AWS]);
    expect(leadsBy(await section())).toEqual({ "hosting:aws": 3 });
  });

  test("features by signal type", async () => {
    const every: SeedSignal[] = [
      { type: "mx_provider", value: { provider: "Google" } },
      { type: "txt_vendor", value: { vendor: "Stripe" } },
      { type: "dns_host", value: { provider: "Cloudflare" } },
      { type: "cname_target", value: { host: "www.x.example", target: "x.vercel.app" } },
      AWS,
      FASTLY,
      { type: "tls_issuer", value: { issuer: "Let's Encrypt" } },
      { type: "tech", value: { name: "React", version: "19" } },
      { type: "subdomain", value: { host: "status.x.example", kind: "status" } },
      page("security"),
      { type: "robots_disallowed", value: { path: "/admin" } },
      job("Platform engineer", ["Kubernetes", "Rust"]),
      { type: "github_org", value: { login: "x", publicRepos: 3, languages: ["Go"] } },
      { type: "infra_file", value: { repo: "x/api", path: "main.tf", kind: "terraform" } },
      team(42),
      { type: "headquarters", value: { country: "DE", city: "Berlin", ...FACTS } },
      { type: "founded", value: { year: 2019, ...FACTS } },
      { type: "leader", value: { name: "Biff Loman", role: "ceo", ...FACTS } },
      post("founder"),
    ];
    await times(3, () => contacted(every));
    const s = await section();
    expect(Object.keys(leadsBy(s)).sort()).toEqual(
      [
        "mx:google",
        "txt:stripe",
        "dns:cloudflare",
        "hosting:aws",
        "cdn:fastly",
        "tls:let's encrypt",
        "tech:react",
        "subdomain:status",
        "page:security",
        "job:kubernetes",
        "job:rust",
        "github:org",
        "infra:terraform",
        "team:11-50",
        "hq:de",
        "leader:ceo",
        "post:founder",
      ].sort(),
    );
    expect(JSON.stringify(s).toLowerCase()).not.toContain("loman");
  });

  test("status history appears as a status feature bucket", async () => {
    const history = (incidents90: number): SeedSignal => ({
      type: "status_history",
      value: {
        vendor: "statuspage",
        incidents30: 0,
        incidents90,
        lastIncidentDays: null,
        longestHours90: null,
      },
    });
    for (const incidents90 of [0, 2, 5]) await times(3, () => contacted([history(incidents90)]));

    const s = await section();

    expect(leadsBy(s)).toEqual({ "status:0": 3, "status:1-2": 3, "status:3+": 3 });
  });

  test("values differing only by surrounding spaces give one feature", async () => {
    await times(2, () => contacted([AWS, job("Backend engineer", ["Rust"])]));
    await contacted([
      { type: "hosting", value: { provider: "AWS ", host: "acme.example" } },
      job("Platform engineer", [" Rust "]),
    ]);
    expect(leadsBy(await section())).toEqual({ "hosting:aws": 3, "job:rust": 3 });
  });

  test("team counts fall into bands at their edges", async () => {
    for (const count of [10, 11, 50, 51, 200, 201]) await times(3, () => contacted([team(count)]));
    expect(leadsBy(await section())).toEqual({
      "team:1-10": 3,
      "team:11-50": 6,
      "team:51-200": 6,
      "team:201+": 3,
    });
  });

  test("the base is contacted leads of the cohort; a lead that skipped contacted is not in it", async () => {
    await times(3, () => contacted([AWS]));
    const skipped = await lead();
    await move(db, skipped, "ready", ago(12));
    await move(db, skipped, "replied", ago(10));
    await seedSignal(db, skipped, AWS, ago(20));
    const early = await seedLead(db, { domain: "early.example", admittedAt: ago(150) });
    await move(db, early, "contacted", ago(100), { services: [a] });
    await seedSignal(db, early, AWS, ago(120));
    const untouched = await lead();
    await seedSignal(db, untouched, AWS, ago(20));
    const s = await section();
    expect({ base: s.base, withoutEvidence: s.withoutEvidence }).toEqual({
      base: 3,
      withoutEvidence: 0,
    });
    expect(leadsBy(s)).toEqual({ "hosting:aws": 3 });
  });

  test("evidence first seen after the latest contact does not count", async () => {
    await times(3, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(30), { services: [a] });
      await move(db, id, "contacted", ago(10), { services: [a] });
      await seedSignal(db, id, AWS, ago(10));
      await seedSignal(db, id, { type: "tech", value: { name: "Go" } }, ago(20));
      await seedSignal(db, id, FASTLY, new Date(ago(10).getTime() + 1));
    });
    expect(leadsBy(await section())).toEqual({ "hosting:aws": 3, "tech:go": 3 });
  });

  test("deleted evidence does not count", async () => {
    await times(3, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(10), { services: [a] });
      await seedFirstSeen(db, id, "hosting:aws|acme.example", ago(20));
    });
    const s = await section();
    expect(s).toEqual({ rows: [], base: 0, withoutEvidence: 3 });
  });

  test("a post published before the contact counts as post:<role>", async () => {
    await times(3, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(10), { services: [a] });
      await seedSignal(db, id, post("founder"), ago(40));
      await seedSignal(db, id, post("cto"), ago(5));
    });
    expect(leadsBy(await section())).toEqual({ "post:founder": 3 });
  });

  test("a team size whose count changed after the contact keeps its band", async () => {
    await times(3, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(10), { services: [a] });
      await seedFirstSeen(db, id, "team_size:40", ago(30));
      await seedSignal(db, id, team(45), ago(5));
    });
    expect(leadsBy(await section())).toEqual({ "team:11-50": 3 });
  });

  test("a leader first seen before the contact does not make a later team size count", async () => {
    await times(3, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(10), { services: [a] });
      const leader: SeedSignal = {
        type: "leader",
        value: { name: "Charley", role: "cto", ...FACTS },
      };
      await seedSignal(db, id, leader, ago(30));
      await seedSignal(db, id, team(45), ago(5));
    });
    expect(leadsBy(await section())).toEqual({ "leader:cto": 3 });
  });

  test("a lead whose only signals give no feature is left out and counted as without evidence", async () => {
    await times(3, () => contacted([AWS]));
    await times(3, () =>
      contacted([
        { type: "cname_target", value: { host: "www.x.example", target: "x.vercel.app" } },
        { type: "robots_disallowed", value: { path: "/admin" } },
        { type: "founded", value: { year: 2019, ...FACTS } },
      ]),
    );
    const s = await section();
    expect({ base: s.base, withoutEvidence: s.withoutEvidence }).toEqual({
      base: 3,
      withoutEvidence: 3,
    });
    expect(counts(await row("hosting:aws"))).toMatchObject({ leads: 3, leadsWithout: 0 });
  });

  test("reply and win rates against base leads without the feature", async () => {
    const withAws = await times(4, () => contacted([AWS]));
    const without = await times(6, () => contacted([FASTLY]));
    for (const id of [withAws[0], withAws[1], without[0]] as string[]) {
      await move(db, id, "replied", ago(8));
    }
    await move(db, withAws[0] as string, "talking", ago(6));
    await move(db, withAws[0] as string, "won", ago(4), { services: [a] });
    const r = await row("hosting:aws");
    expect(counts(r)).toEqual({
      leads: 4,
      replied: 2,
      won: 1,
      leadsWithout: 6,
      repliedWithout: 1,
      wonWithout: 0,
    });
    expect(r.replyDeltaPts).toBeCloseTo(100 / 3, 6);
    expect(r.winDeltaPts).toBe(25);
  });

  test("vs without is null when every base lead has the feature", async () => {
    const ids = await times(3, () => contacted([AWS]));
    await move(db, ids[0] as string, "replied", ago(8));
    const r = await row("hosting:aws");
    expect(r).toMatchObject({ leadsWithout: 0, replyDeltaPts: null, winDeltaPts: null });
  });

  test("won with All is any current win; with a service selected it is a win with that service", async () => {
    const [wonWithB, wonWithA] = await times(3, () => contacted([AWS], [a]));
    await move(db, wonWithB as string, "won", ago(5), { services: [b] });
    await move(db, wonWithA as string, "won", ago(5), { services: [a] });
    expect((await row("hosting:aws")).won).toBe(2);
    expect((await row("hosting:aws", a)).won).toBe(1);
  });

  test("a selected service limits the base, without included, to leads pitched it at their latest contact", async () => {
    await times(3, () => contacted([AWS], [a]));
    await times(3, () => contacted([AWS, FASTLY], [b]));
    await times(2, () => contacted([], [b]));
    await times(3, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(30), { services: [a] });
      await move(db, id, "contacted", ago(10), { services: [b] });
      await seedSignal(db, id, AWS, ago(40));
    });
    const s = await section(a);
    expect({ base: s.base, withoutEvidence: s.withoutEvidence }).toEqual({
      base: 3,
      withoutEvidence: 0,
    });
    expect(s.rows.map(counts)).toEqual([
      { leads: 3, replied: 0, won: 0, leadsWithout: 0, repliedWithout: 0, wonWithout: 0 },
    ]);
    const all = await section();
    expect({ base: all.base, withoutEvidence: all.withoutEvidence }).toEqual({
      base: 9,
      withoutEvidence: 2,
    });
  });

  test("a lead re-contacted after a reset is judged at its new contact", async () => {
    await times(3, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(30), { services: [a] });
      await move(db, id, "replied", ago(28));
      await move(db, id, "new", ago(25), { reset: true });
      await move(db, id, "contacted", ago(10), { services: [a] });
      await seedSignal(db, id, AWS, ago(20));
    });
    expect(counts(await row("hosting:aws"))).toMatchObject({ leads: 3, replied: 0 });
  });

  test("a lead with two founder posts counts once in post:founder", async () => {
    await times(3, () =>
      contacted([
        post("founder"),
        post("founder"),
        job("Backend engineer", ["Rust"]),
        job("Platform engineer", ["rust", "Go"]),
      ]),
    );
    await times(2, () => contacted([AWS]));
    const s = await section();
    expect(s.base).toBe(5);
    expect(counts(await row("post:founder"))).toMatchObject({ leads: 3, leadsWithout: 2 });
    expect(counts(await row("job:rust"))).toMatchObject({ leads: 3, leadsWithout: 2 });
  });

  test("comparable rows come first by the size of the reply difference, negatives included; the rest follow by leads", async () => {
    const dns: SeedSignal = { type: "dns_host", value: { provider: "Route53" } };
    const react: SeedSignal = { type: "tech", value: { name: "React" } };
    const ids = await times(30, async () => {
      const id = await lead();
      await move(db, id, "contacted", ago(10), { services: [a] });
      return id;
    });
    for (const [i, id] of ids.entries()) {
      const evidence: SeedSignal[] = [dns];
      if (i < 10) evidence.push(AWS);
      if (i >= 10 && i < 20) evidence.push(FASTLY);
      if (i < 5 || i >= 20) evidence.push(react);
      if (i >= 20 && i < 25) evidence.push(page("security"));
      if (i >= 25 && i < 28) evidence.push(page("team"));
      if (i >= 27) evidence.push(page("about"));
      for (const s of evidence) await seedSignal(db, id, s, ago(20));
      if (i < 6) await move(db, id, "replied", ago(8));
    }
    const s = await section();
    expect(s.rows.map((r) => [r.feature, r.leads, r.replyDeltaPts])).toEqual([
      ["hosting:aws", 10, 60],
      ["cdn:fastly", 10, -30],
      ["tech:react", 15, expect.closeTo(80 / 3, 6)],
      ["dns:route53", 30, null],
      ["page:security", 5, expect.closeTo(-24, 6)],
      ["page:about", 3, expect.closeTo(-200 / 9, 6)],
      ["page:team", 3, expect.closeTo(-200 / 9, 6)],
    ]);
  }, 15_000);
});
