import { describe, expect, test } from "bun:test";
import { type SourceConfig, TENDER_SELECTION_DEFAULT, type TenderRecord } from "@willy/shared";
import {
  discoverTed,
  partiesOf,
  TED_SEARCH_URL,
  type Notice as TedNotice,
} from "../src/plugins/sources/ted";
import { groupParties, type TenderParty } from "../src/plugins/sources/tenders";
import { SourceRunOutputSchema } from "../src/plugins/step-schemas";

const dir = `${import.meta.dir}/fixtures/sources`;
type Notice = Record<string, unknown>;
const notices = async (name: string): Promise<Notice[]> =>
  ((await Bun.file(`${dir}/${name}`).json()) as { notices: Notice[] }).notices;
const signal = new AbortController().signal;
const log = () => {};
const SINCE = "2026-11-20T05:00:00.000Z";

interface Sent {
  url: string;
  method: string | undefined;
  contentType: string | null;
  body: { query: string; fields: string[]; page: number; limit: number };
}

/** A TED search stub answering each query with the given notices of the queried buyer country. */
function tedStub(all: Notice[], sent: Sent[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Sent["body"];
    sent.push({
      url: String(input),
      method: init?.method,
      contentType: new Headers(init?.headers).get("content-type"),
      body,
    });
    const country = /buyer-country IN \((\w{3})\)/.exec(body.query)?.[1];
    const rows = all.filter((n) => (n["buyer-country"] as string[]).includes(country ?? ""));
    const page = body.page === 1 ? rows : [];
    return Response.json({ notices: page, totalNoticeCount: rows.length, timedOut: false });
  }) as unknown as typeof fetch;
}

const config = (over: Partial<SourceConfig<"ted">> = {}): SourceConfig<"ted"> => ({
  ...TENDER_SELECTION_DEFAULT,
  countries: ["RO", "GR", "IE"],
  ...over,
});

const run = (all: Notice[], over: Partial<SourceConfig<"ted">> = {}, sent: Sent[] = []) =>
  discoverTed(config(over), SINCE, { signal, log, fetch: tedStub(all, sent), spacingMs: 0 });

const withNotice = (base: Notice, over: Notice): Notice => ({ ...base, ...over });

const record = (over: Partial<TenderRecord> = {}): TenderRecord => ({
  source: "ted",
  noticeId: "1-2026",
  role: "buyer",
  title: "Hosting services",
  buyer: "Loman Agency",
  url: "https://ted.europa.eu/en/notice/-/detail/1-2026",
  publishedAt: "2026-11-25T23:00:00.000Z",
  cpv: ["72400000"],
  matchedBy: "code",
  noticeType: "tender",
  ...over,
});

const party = (website: string | null, over: Partial<TenderRecord> = {}): TenderParty => ({
  name: "Loman Agency",
  website,
  country: "RO",
  record: record(over),
});

describe("discoverTed", () => {
  test("a CPV-coded notice yields its buyer and winner as candidates with tender records", async () => {
    const out = await run(await notices("ted-award.json"));

    const byDomain = new Map(out.candidates.map((c) => [c.domain, c]));
    expect([...byDomain.keys()].sort()).toEqual([
      "asseco-see.ro",
      "cfrcalatori.ro",
      "housing.gov.ie",
      "waystone.com",
    ]);
    const buyer = byDomain.get("cfrcalatori.ro");
    expect(buyer?.name).toBe('SNTFC "CFR CALATORI" S.A.');
    expect(buyer?.sourceUrl).toBe("https://ted.europa.eu/en/notice/-/detail/823943-2026");
    expect(buyer?.tenders).toEqual([
      {
        source: "ted",
        noticeId: "823943-2026",
        role: "buyer",
        title: expect.stringMatching(/^Servicii de închiriere platforme hardware/),
        buyer: 'SNTFC "CFR CALATORI" S.A.',
        url: "https://ted.europa.eu/en/notice/-/detail/823943-2026",
        publishedAt: "2026-11-25T23:00:00.000Z",
        valueAmount: 26513784,
        currency: "RON",
        cpv: ["72590000"],
        activity: "rail",
        matchedBy: "code",
        noticeType: "award",
      },
    ]);
    const winner = byDomain.get("asseco-see.ro");
    expect(winner?.name).toBe("ASEE Solutions");
    expect(winner?.tenders.map((t) => [t.role, t.buyer, t.noticeId])).toEqual([
      ["winner", 'SNTFC "CFR CALATORI" S.A.', "823943-2026"],
    ]);
    expect(byDomain.get("waystone.com")?.tenders[0]?.cpv).toEqual([
      "72000000",
      "72600000",
      "72500000",
      "72700000",
      "72800000",
      "72120000",
      "72251000",
      "72225000",
    ]);
  });

  test("a keyword-only notice passes only with an IT-adjacent CPV division", async () => {
    const out = await run(await notices("ted-keyword-only.json"));

    expect(out.candidates.map((c) => c.domain)).toEqual(["pobal.ie"]);
    expect(out.candidates[0]?.tenders[0]?.matchedBy).toBe("keyword");
    expect(out.skipped?.filtered).toBe(1);
  });

  test("a notice not in the expected shape is counted as filtered and the others are read", async () => {
    const all = await notices("ted-award.json");
    const out = await run([...all, { "publication-number": 7, "buyer-country": ["ROU"] }]);

    expect(out.candidates.length).toBeGreaterThan(0);
    expect(out.skipped?.filtered).toBe(1);
  });

  test("a page of only notices not in the expected shape fails the run", async () => {
    await expect(run([{ "publication-number": 7, "buyer-country": ["ROU"] }])).rejects.toThrow(
      "none in the expected shape",
    );
  });

  test("a notice of another form type is filtered", async () => {
    const [tender] = await notices("ted-tender.json");
    if (!tender) throw new Error("fixture missing");
    const out = await run([withNotice(tender, { "form-type": "consultation" })]);

    expect(out.candidates).toEqual([]);
    expect(out.skipped).toEqual({ filtered: 1, no_domain: 0, shared_host: 0 });
  });

  test("a single-winner award pairs the winner with its website; a multi-winner award's winners count no_domain", async () => {
    const award = await run(await notices("ted-award.json"));
    expect(
      award.candidates.filter((c) => c.tenders[0]?.role === "winner").map((c) => c.domain),
    ).toEqual(expect.arrayContaining(["asseco-see.ro", "waystone.com"]));

    const multi = await run(await notices("ted-multi-winner.json"), {
      cpv: [...TENDER_SELECTION_DEFAULT.cpv, "34300000"],
    });
    expect(multi.candidates.map((c) => [c.domain, c.tenders[0]?.role])).toEqual([
      ["ratph.ro", "buyer"],
    ]);
    expect(multi.skipped).toEqual({ filtered: 0, no_domain: 3, shared_host: 0 });
  });

  test("a buyer website without a scheme (www.ekt.gr) becomes a candidate", async () => {
    const out = await run(await notices("ted-tender.json"));

    const ekt = out.candidates.find((c) => c.domain === "ekt.gr");
    expect(ekt?.url).toBe("https://www.ekt.gr/");
    expect(ekt?.tenders[0]?.noticeId).toBe("821091-2026");
  });

  test("an uppercase Greek title matches a lower-case accented keyword, and a cedilla ş matches ș", async () => {
    const [, greek] = await notices("ted-keyword-only.json");
    if (!greek) throw new Error("fixture missing");
    const it = { "classification-cpv": ["30200000"] };
    const out = await run(
      [
        withNotice(greek, {
          ...it,
          "title-proc": { ell: "ΦΙΛΟΞΕΝΙΑΣ ΙΣΤΟΣΕΛΙΔΩΝ ΤΟΥ ΔΗΜΟΥ" },
        }),
        withNotice(greek, {
          ...it,
          "publication-number": "900001-2026",
          "buyer-internet-address": ["https://www.primaria.ro"],
          "buyer-country": ["ROU"],
          "title-proc": { ron: "LUCRĂRI DE ŞANTIER PENTRU CENTRUL DE DATE" },
        }),
      ],
      { keywords: { el: ["φιλοξενία"], ro: ["șantier"] } },
    );

    expect(out.candidates.map((c) => [c.domain, c.tenders[0]?.matchedBy]).sort()).toEqual([
      ["peristeri.gr", "keyword"],
      ["primaria.ro", "keyword"],
    ]);
  });

  test("a publication date with an offset becomes a datetime", async () => {
    const out = await run(await notices("ted-tender.json"));

    const tender = out.candidates.find((c) => c.domain === "spitalmoinesti.ro")?.tenders[0];
    expect(tender?.publishedAt).toBe("2026-11-25T23:00:00.000Z");
    expect(tender?.deadline).toBe("2026-12-27T22:00:00.000Z");
  });

  test("a deadline joins the lot's date with its time", async () => {
    const [tender] = await notices("ted-tender.json");
    if (!tender) throw new Error("fixture missing");
    const out = await run([
      withNotice(tender, {
        "deadline-receipt-tender-date-lot": ["2026-12-28+02:00", "2026-12-20+02:00"],
        "deadline-receipt-tender-time-lot": ["12:00:00+02:00", "15:30:00+02:00"],
      }),
    ]);

    expect(out.candidates[0]?.tenders[0]?.deadline).toBe("2026-12-20T13:30:00.000Z");
  });

  test("planning, cont-modif and dir-awa-pre notices are filtered", async () => {
    const out = await run(await notices("ted-other-forms.json"));

    expect(out.candidates).toEqual([]);
    expect(out.skipped).toEqual({ filtered: 3, no_domain: 0, shared_host: 0 });
  });

  test("a role switched off yields no candidates of that role", async () => {
    const out = await run(await notices("ted-award.json"), { roles: ["buyer"] });

    expect(out.candidates.map((c) => c.domain).sort()).toEqual([
      "cfrcalatori.ro",
      "housing.gov.ie",
    ]);
    expect(out.candidates.flatMap((c) => c.tenders.map((t) => t.role))).toEqual(["buyer", "buyer"]);
  });

  test("no output field holds a contact name, email or phone", async () => {
    const [award] = await notices("ted-award.json");
    if (!award) throw new Error("fixture missing");
    const contacts = {
      "buyer-contact-point": { ron: ["Linda Loman"] },
      "buyer-email": ["linda@cfrcalatori.ro"],
      "buyer-phone": ["+40 21 555 0100"],
      "winner-contact-point": { ron: ["Biff Loman"] },
      "winner-email": ["biff@asseco-see.ro"],
      "winner-phone": ["+40 21 555 0199"],
    };
    const sent: Sent[] = [];
    const out = await run([withNotice(award, contacts)], {}, sent);

    const text = JSON.stringify(out);
    expect(out.candidates.length).toBe(2);
    for (const value of ["Loman", "linda@", "biff@", "555 01"]) expect(text).not.toContain(value);
    for (const s of sent) {
      expect(s.body.fields.filter((f) => /contact|email|phone|fax/.test(f))).toEqual([]);
    }
  });

  test("ISO 3 countries become ISO 2", async () => {
    const out = await run(await notices("ted-award.json"));

    const countries = Object.fromEntries(out.candidates.map((c) => [c.domain, c.facts.country]));
    expect(countries).toEqual({
      "asseco-see.ro": "RO",
      "cfrcalatori.ro": "RO",
      "housing.gov.ie": "IE",
      "waystone.com": "IE",
    });
  });

  test("the request asks for notices since the given time; the cursor is the newest publication seen", async () => {
    const sent: Sent[] = [];
    const out = await run(await notices("ted-award.json"), { countries: ["RO", "IE"] }, sent);

    expect(sent.map((s) => [s.url, s.method, s.contentType])).toEqual([
      [TED_SEARCH_URL, "POST", "application/json"],
      [TED_SEARCH_URL, "POST", "application/json"],
    ]);
    expect(sent.map((s) => s.body.query)).toEqual([
      expect.stringMatching(/^buyer-country IN \(ROU\) AND publication-date >= 20261120 AND /),
      expect.stringMatching(/^buyer-country IN \(IRL\) AND publication-date >= 20261120 AND /),
    ]);
    expect(out.cursor).toBe("2026-11-30T23:00:00.000Z");
  });

  test("a search past 60 full pages fails the run", async () => {
    const [tender] = await notices("ted-tender.json");
    if (!tender) throw new Error("fixture missing");
    const page = Array.from({ length: 250 }, (_, i) =>
      withNotice(tender, { "publication-number": `${700000 + i}-2026` }),
    );
    let requests = 0;
    const endless = (async () => {
      requests++;
      return Response.json({ notices: page });
    }) as unknown as typeof fetch;

    await expect(
      discoverTed(config({ countries: ["RO"] }), SINCE, {
        signal,
        log,
        fetch: endless,
        spacingMs: 0,
      }),
    ).rejects.toThrow("more than 60 pages");
    expect(requests).toBe(60);
  });

  test("unpaired parties carry no country; a paired one carries its own", async () => {
    const [award] = await notices("ted-keyword-only.json");
    const [single] = await notices("ted-award.json");
    if (!award || !single) throw new Error("fixture missing");
    const record = {
      source: "ted" as const,
      noticeId: "1-2026",
      title: "Staff",
      buyer: "Pobal",
      url: "https://ted.europa.eu/en/notice/-/detail/1-2026",
      publishedAt: "2026-11-29T23:00:00.000Z",
      cpv: ["79600000"],
      matchedBy: "keyword" as const,
      noticeType: "award" as const,
    };
    const unpaired = withNotice(award, {
      "winner-name": { eng: ["Staffline", "Staffline", "Cpl"] },
      "winner-country": ["GBR", "GBR", "IRL"],
    }) as TedNotice;

    expect(partiesOf(unpaired, "winner", record).map((p) => [p.name, p.country])).toEqual([
      ["Staffline", undefined],
      ["Cpl", undefined],
    ]);
    expect(
      partiesOf(single as TedNotice, "winner", record).map((p) => [p.name, p.country]),
    ).toEqual([["ASEE Solutions", "RO"]]);
  });

  test("a full page asks for the next one", async () => {
    const [tender] = await notices("ted-tender.json");
    if (!tender) throw new Error("fixture missing");
    const sent: Sent[] = [];
    const page = Array.from({ length: 250 }, (_, i) =>
      withNotice(tender, { "publication-number": `${700000 + i}-2026` }),
    );
    const fetchPages = (async (_input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Sent["body"];
      sent.push({ url: "", method: init?.method, contentType: null, body });
      return Response.json({ notices: body.page === 1 ? page : [] });
    }) as unknown as typeof fetch;

    const out = await discoverTed(config({ countries: ["RO"] }), SINCE, {
      signal,
      log,
      fetch: fetchPages,
      spacingMs: 0,
    });

    expect(sent.map((s) => s.body.page)).toEqual([1, 2]);
    expect(out.candidates[0]?.tenders.length).toBe(20);
  });
});

describe("groupParties", () => {
  test("parties of one registrable domain become one candidate carrying all their tenders, newest first, at most 20", () => {
    const parties = Array.from({ length: 24 }, (_, i) =>
      party(i % 2 === 0 ? "https://www.loman.ro/" : "loman.ro/contact", {
        noticeId: `${i}-2026`,
        publishedAt: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(),
      }),
    );
    parties[23] = { ...(parties[23] as TenderParty), name: "Loman Agency SA" };

    const { candidates } = groupParties(parties);

    expect(candidates.length).toBe(1);
    expect(candidates[0]?.name).toBe("Loman Agency SA");
    expect(candidates[0]?.domain).toBe("loman.ro");
    expect(candidates[0]?.facts).toEqual({ country: "RO" });
    expect(candidates[0]?.tenders.map((t) => t.noticeId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `${23 - i}-2026`),
    );
  });

  test("odd party websites are skipped with the right reason", () => {
    const { candidates, skipped } = groupParties([
      party("https://www.gov.uk/government/organisations/x"),
      party("https://www.gov.ie/en/x"),
      party("www.gov.ro/agentie"),
      party("mailto:x@y.ro"),
      party("ftp://y.ro"),
      party("http://10.0.0.1"),
      party(null),
      party("https://www.cabinetoffice.gov.uk"),
    ]);

    expect(skipped).toEqual({ shared_host: 3, no_domain: 4 });
    expect(candidates.map((c) => c.domain)).toEqual(["cabinetoffice.gov.uk"]);
  });

  test("subdomains of a shared host that is no public suffix skip; a body under gov.uk is kept", () => {
    const { candidates, skipped } = groupParties([
      party("https://anaf.gov.ro"),
      party("https://nhsggc.scot.nhs.uk/about"),
      party("https://x.scot.nhs.uk"),
      party("https://digital.cabinetoffice.gov.uk"),
    ]);

    expect(skipped).toEqual({ shared_host: 3, no_domain: 0 });
    expect(candidates.map((c) => c.domain)).toEqual(["cabinetoffice.gov.uk"]);
  });
});

describe("TED live (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(process.env.WILLY_LIVE_TESTS !== "1")(
    "one country's notices of the last day parse into a source run result",
    async () => {
      const since = new Date(Date.now() - 86_400_000).toISOString();
      const out = await discoverTed(config({ countries: ["IE"] }), since, { signal, log });

      expect(SourceRunOutputSchema.parse(out).skipped).toBeDefined();
    },
    30_000,
  );
});
