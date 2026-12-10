import { describe, expect, test } from "bun:test";
import { QuotaExhausted } from "@willy/harness";
import type { Signal } from "@willy/shared";
import { parseRobots, ruleAllows } from "../src/net/robots";
import { enrichGithub } from "../src/plugins/enrich/github";
import { enrichJobs } from "../src/plugins/enrich/jobs";
import { enrichPages, siteMetaOf } from "../src/plugins/enrich/pages";
import { STEPS } from "../src/plugins/step-schemas";
import type { ToolRunner } from "../src/tools/ctx";
import { ctxOf, html, json, type Reply, router } from "./web-fakes";

const dir = `${import.meta.dir}/fixtures/web`;
const fixture = (name: string) => Bun.file(`${dir}/${name}`).text();
const ofType = <T extends Signal["type"]>(signals: Signal[], type: T) =>
  signals.filter((s): s is Extract<Signal, { type: T }> => s.type === type);

const payload = { domain: "acme.example", baseUrl: "https://acme.example/" };

async function siteRoutes(robots = "robots-allow-all.txt"): Promise<Record<string, Reply>> {
  return {
    "https://acme.example/robots.txt": new Response(await fixture(robots)),
    "https://acme.example/": html(await fixture("home.html")),
    "https://acme.example/security": html(await fixture("security.html")),
    "https://acme.example/company/team": html(await fixture("team.html")),
    "https://acme.example/careers": html(await fixture("careers.html")),
    "https://acme.example/legal/privacy-policy": html(await fixture("security.html")),
    "https://status.acme.example/robots.txt": new Response("", { status: 404 }),
    "https://status.acme.example/": html(await fixture("team.html")),
  };
}

describe("pages", () => {
  test("classifies security, careers and team pages and returns links", async () => {
    const { fetch, requested } = router(await siteRoutes());
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(STEPS.enrich_pages.result.safeParse(out).success).toBe(true);
    expect(out.pages.map((p) => [p.kind, p.url])).toEqual([
      ["home", "https://acme.example/"],
      ["security", "https://acme.example/security"],
      ["team", "https://acme.example/company/team"],
      ["careers", "https://acme.example/careers"],
      ["status", "https://status.acme.example/"],
      ["privacy", "https://acme.example/legal/privacy-policy"],
    ]);
    expect(out.pages.find((p) => p.kind === "security")?.text).toBe(
      "Acme example security practices.",
    );
    expect(ofType(out.signals, "page").find((s) => s.value.kind === "security")?.value.title).toBe(
      "Security at Acme",
    );
    expect(out.links.careers).toEqual([
      "https://acme.example/careers",
      "https://boards.greenhouse.io/acmeexample",
      "https://jobs.lever.co/acme-example",
    ]);
    expect(out.links.github).toEqual([
      "https://github.com/acme-example-org",
      "https://github.com/acme-other",
    ]);
    expect(requested).not.toContain("https://other.example/security");
    expect(requested.filter((u) => u.endsWith("/robots.txt"))).toHaveLength(2);
  });

  test("robots disallow skips the page", async () => {
    const { fetch, requested } = router(await siteRoutes("robots-disallow-security.txt"));
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(requested).not.toContain("https://acme.example/security");
    expect(out.pages.map((p) => p.kind)).not.toContain("security");
    expect(ofType(out.signals, "robots_disallowed").map((s) => s.value.path)).toEqual([
      "/security",
    ]);
    expect(out.pages.map((p) => p.kind)).toContain("careers");
  });

  test("robots 5xx disallows every page", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/robots.txt"] = new Response("", { status: 503 });
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages).toEqual([]);
    expect(requested).not.toContain("https://acme.example/");
  });

  test("page text is capped", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/"] = html("<title>Big</title><p>x</p>");
    const bigRun: ToolRunner = async () => ({
      stdout: JSON.stringify({ title: "Big", text: "y".repeat(80_000) }),
      stderr: "",
      code: 0,
    });
    const { fetch } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch, { run: bigRun }));
    expect(out.pages[0]?.text).toHaveLength(50_000);
    expect(STEPS.enrich_pages.result.safeParse(out).success).toBe(true);
  });

  test("redirects are followed on the same site with robots checked per hop", async () => {
    const routes = await siteRoutes("robots-disallow-security.txt");
    routes["https://acme.example/"] = new Response(null, {
      status: 301,
      headers: { location: "https://www.acme.example/" },
    });
    routes["https://www.acme.example/robots.txt"] = new Response("User-agent: *\nDisallow:\n");
    routes["https://www.acme.example/"] = html(await fixture("home.html"));
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages[0]).toMatchObject({ kind: "home", url: "https://www.acme.example/" });
    expect(requested).toContain("https://www.acme.example/robots.txt");
  });

  test("a redirect from the lead's site to another site is followed and the page records the final URL", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/security"] = new Response(null, {
      status: 302,
      headers: { location: "https://trust.elsewhere.example/acme" },
    });
    routes["https://trust.elsewhere.example/robots.txt"] = new Response("", { status: 404 });
    routes["https://trust.elsewhere.example/acme"] = html(await fixture("security.html"));
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages.find((p) => p.kind === "security")?.url).toBe(
      "https://trust.elsewhere.example/acme",
    );
    const page = ofType(out.signals, "page").find((s) => s.value.kind === "security");
    expect(page?.url).toBe("https://trust.elsewhere.example/acme");
    expect(requested).toContain("https://trust.elsewhere.example/robots.txt");
  });

  test("a robots.txt redirecting to another site gives no false robots_disallowed", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/robots.txt"] = new Response(null, {
      status: 301,
      headers: { location: "https://acme.io/robots.txt" },
    });
    routes["https://acme.io/robots.txt"] = new Response("User-agent: *\nDisallow:\n");
    const { fetch } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(ofType(out.signals, "robots_disallowed")).toEqual([]);
    expect(out.pages[0]).toMatchObject({ kind: "home", url: "https://acme.example/" });
  });

  test("a lead page redirecting to a platform gives no page, org data, links or signals from it", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/company/team"] = new Response(null, {
      status: 301,
      headers: { location: "https://medium.com/acme/team" },
    });
    routes["https://medium.com/robots.txt"] = new Response("", { status: 404 });
    routes["https://medium.com/acme/team"] = html(
      `<title>Medium</title><p>platform</p><a href="https://github.com/medium">GitHub</a><script type="application/ld+json">${JSON.stringify(
        {
          "@context": "https://schema.org",
          "@type": "Organization",
          name: "Medium",
          url: "https://medium.com",
          foundingDate: "2012",
          numberOfEmployees: 200,
        },
      )}</script>`,
    );
    const { fetch } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages.some((p) => p.url.includes("medium.com"))).toBe(false);
    expect(out.signals.some((s) => s.url.includes("medium.com"))).toBe(false);
    expect(out.orgData.some((o) => JSON.stringify(o).includes("Medium"))).toBe(false);
    expect(out.links.github).not.toContain("https://github.com/medium");
  });

  test("robots.txt refusing a foreign hop stops the chain", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/security"] = new Response(null, {
      status: 302,
      headers: { location: "https://trust.elsewhere.example/acme" },
    });
    routes["https://trust.elsewhere.example/robots.txt"] = new Response(
      "User-agent: *\nDisallow: /\n",
    );
    routes["https://trust.elsewhere.example/acme"] = html(await fixture("security.html"));
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(requested).not.toContain("https://trust.elsewhere.example/acme");
    expect(out.pages.map((p) => p.kind)).not.toContain("security");
  });

  test("a home page redirecting to a parking host gives no pages and no signals", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/"] = new Response(null, {
      status: 302,
      headers: { location: "https://www.hugedomains.com/domain_profile.cfm?d=acme.example" },
    });
    routes["https://acme.example/robots.txt"] = new Response(null, {
      status: 302,
      headers: { location: "https://www.hugedomains.com/robots.txt" },
    });
    routes["https://acme.example/.well-known/security.txt"] = new Response(null, {
      status: 302,
      headers: { location: "https://www.hugedomains.com/" },
    });
    routes["https://acme.example/sitemap.xml"] = new Response(null, {
      status: 302,
      headers: { location: "https://www.hugedomains.com/" },
    });
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages).toEqual([]);
    expect(out.signals).toEqual([]);
    expect(requested.some((u) => u.includes("hugedomains.com"))).toBe(false);
  });

  test("a redirect loop stops after five hops", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/"] = () =>
      new Response(null, { status: 302, headers: { location: "/" } });
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages).toEqual([]);
    expect(requested.filter((u) => u === "https://acme.example/")).toHaveLength(6);
  });

  test("a redirect between two github.io sites is refused", async () => {
    const routes: Record<string, Reply> = {
      "https://a.github.io/robots.txt": new Response("", { status: 404 }),
      "https://a.github.io/": new Response(null, {
        status: 302,
        headers: { location: "https://b.github.io/" },
      }),
      "https://b.github.io/": html("<title>B</title><p>b</p>"),
    };
    const { fetch, requested } = router(routes);
    const out = await enrichPages(
      { domain: "a.github.io", baseUrl: "https://a.github.io/" },
      ctxOf(fetch),
    );
    expect(out.pages).toEqual([]);
    expect(requested).not.toContain("https://b.github.io/");
  });

  test("robots 429 disallows every page", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/robots.txt"] = new Response("", { status: 429 });
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages).toEqual([]);
    expect(requested).not.toContain("https://acme.example/");
  });

  test("non-HTML responses are not extracted", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/security"] = new Response("%PDF", {
      headers: { "content-type": "application/pdf" },
    });
    const { fetch } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages.map((p) => p.kind)).not.toContain("security");
  });

  test("enrich_pages returns orgData", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/company/team"] = html(await fixture("org-jsonld.html"));
    const { fetch } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.orgData).toEqual([
      {
        url: "https://acme.example/company/team",
        numberOfEmployees: { min: 11, max: 50 },
        foundingDate: "2019-03-01",
        addressCountry: "PT",
        addressLocality: "Lisbon",
        founders: ["Willy Loman", "Biff Loman"],
      },
    ]);
  });

  test("enrich_pages returns the home page's meta description, og:description and keywords", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/"] = html(
      `<html><head>
<meta name="Description" content="Acme &amp; Sons  haul freight.">
<meta content="We move things." property="og:description">
<meta name='keywords' content='freight, haulage,, ${"k".repeat(100)}, a, b, c, d, e, f, g, h'>
</head><body><p>Acme</p><a href="/company/team">Our team</a></body></html>`,
    );
    routes["https://acme.example/company/team"] = html(
      '<html><head><meta name="description" content="Team page"></head><body><p>Team</p></body></html>',
    );
    const out = await enrichPages(payload, ctxOf(router(routes).fetch));
    expect(out.siteMeta).toEqual({
      description: "Acme & Sons haul freight.",
      ogDescription: "We move things.",
      keywords: ["freight", "haulage", "k".repeat(80), "a", "b", "c", "d", "e", "f", "g"],
    });
  });

  test("a home page without meta tags gives empty siteMeta", async () => {
    const out = await enrichPages(payload, ctxOf(router(await siteRoutes()).fetch));
    expect(out.siteMeta).toEqual({ keywords: [] });
  });

  test("siteMetaOf reads og:site_name", () => {
    expect(siteMetaOf('<meta property="og:site_name" content=" Acme  Tools ">')).toEqual({
      siteName: "Acme Tools",
      keywords: [],
    });
  });

  test("enrich_pages names the organization of the home page only", async () => {
    const routes = await siteRoutes();
    const org = (name: string) =>
      `<script type="application/ld+json">${JSON.stringify({ "@type": "Organization", name, url: "https://acme.example" })}</script>`;
    routes["https://acme.example/"] = html(
      `<html><head>${org("Acme Tools")}</head><body><p>Acme</p><a href="/company/team">Our team</a></body></html>`,
    );
    routes["https://acme.example/company/team"] = html(
      `<html><head>${org("Team Org")}</head><body><p>Team</p></body></html>`,
    );
    const out = await enrichPages(payload, ctxOf(router(routes).fetch));
    expect(out.siteMeta).toEqual({ orgName: "Acme Tools", keywords: [] });
  });

  test("enrich_pages returns feed links", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/"] = html(
      '<html><head><link rel="alternate" type="application/rss+xml" href="/feed.xml"></head><body><p>Acme</p></body></html>',
    );
    const one = await enrichPages(payload, ctxOf(router(routes).fetch));
    expect(one.feeds).toEqual(["https://acme.example/feed.xml"]);

    routes["https://acme.example/"] = html(await fixture("feeds.html"));
    const many = await enrichPages(payload, ctxOf(router(routes).fetch));
    expect(many.feeds).toEqual([
      "https://acme.example/feed.xml",
      "https://acme.example/atom.xml",
      ...[2, 3, 4, 5, 6, 7, 8, 9].map((i) => `https://acme.example/feed/${i}.xml`),
    ]);
  });

  test("enrich_pages returns status links on any site and hosted statuspage links", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/"] = html(
      (await fixture("home.html")).replace(
        "</main>",
        '<a href="https://acme.statuspage.io/">Incidents</a><a href="https://www.linkedin.com/company/acme/status">Status</a></main>',
      ),
    );
    const out = await enrichPages(payload, ctxOf(router(routes).fetch));
    expect(out.links.status).toEqual([
      "https://status.acme.example/",
      "https://acme.statuspage.io/",
    ]);
  });
});

describe("pages security.txt", () => {
  const SEC = "https://acme.example/.well-known/security.txt";
  const text = (body: string, init?: ResponseInit) =>
    new Response(body, { ...init, headers: { "content-type": "text/plain; charset=utf-8" } });
  const secOf = async (extra: Record<string, Reply>, ctxExtra: object = {}) => {
    const { fetch, requested } = router({ ...(await siteRoutes()), ...extra });
    const out = await enrichPages(payload, ctxOf(fetch, ctxExtra));
    return { out, requested, txt: ofType(out.signals, "security_txt") };
  };

  test("a security.txt with Contact is present", async () => {
    const { txt } = await secOf({
      [SEC]: text("Contact: mailto:security@acme.example\nExpires: 2099-01-01T00:00:00Z"),
    });
    expect(txt).toHaveLength(1);
    expect(txt[0]?.value).toEqual({
      host: "acme.example",
      present: true,
      expired: false,
      contact: true,
    });
    expect(txt[0]?.url).toBe(SEC);
    expect(txt[0]?.step).toBe("pages");
    expect(txt[0]?.strength).toBe("strong");
  });

  test("a past Expires is expired and a missing Contact says so", async () => {
    const { txt } = await secOf({
      [SEC]: text("Expires: 2020-01-01T00:00:00Z\nPolicy: https://acme.example/policy"),
    });
    expect(txt[0]?.value).toEqual({
      host: "acme.example",
      present: true,
      expired: true,
      contact: false,
    });
  });

  test("a 404 is not present", async () => {
    const { txt } = await secOf({});
    expect(txt[0]?.value).toEqual({
      host: "acme.example",
      present: false,
      expired: false,
      contact: false,
    });
  });

  test("an HTML page answering 200 is not present", async () => {
    const { txt } = await secOf({ [SEC]: html("<p>Contact: us</p>") });
    expect(txt[0]?.value.present).toBe(false);
  });

  test("a redirect to another site is followed and records its host", async () => {
    const final = "https://other.example/.well-known/security.txt";
    const { txt } = await secOf({
      [SEC]: new Response(null, { status: 301, headers: { location: final } }),
      [final]: text("Contact: mailto:sec@other.example"),
    });
    expect(txt[0]?.value).toEqual({
      host: "other.example",
      present: true,
      expired: false,
      contact: true,
    });
    expect(txt[0]?.url).toBe(final);
  });

  test("a fetch error emits nothing", async () => {
    const { out, txt } = await secOf({
      [SEC]: () => {
        throw new Error("boom");
      },
    });
    expect(txt).toHaveLength(0);
    expect(out.pages.length).toBeGreaterThan(0);
  });

  test("robots disallowing /.well-known/ fetches nothing and records the disallow", async () => {
    const { out, requested, txt } = await secOf({
      "https://acme.example/robots.txt": new Response("User-agent: *\nDisallow: /.well-known/\n"),
      [SEC]: text("Contact: mailto:security@acme.example"),
    });
    expect(requested).not.toContain(SEC);
    expect(txt).toHaveLength(0);
    expect(
      ofType(out.signals, "robots_disallowed").some((s) =>
        s.value.path.startsWith("/.well-known/"),
      ),
    ).toBe(true);
  });

  test("a 500 emits nothing", async () => {
    const { txt } = await secOf({ [SEC]: new Response("oops", { status: 500 }) });
    expect(txt).toHaveLength(0);
  });

  test("a 403 emits nothing", async () => {
    const { txt } = await secOf({ [SEC]: new Response("no", { status: 403 }) });
    expect(txt).toHaveLength(0);
  });

  test("a redirect to another site whose robots disallows the path is not fetched", async () => {
    const final = "https://other.example/.well-known/security.txt";
    const { requested, txt } = await secOf({
      [SEC]: new Response(null, { status: 301, headers: { location: final } }),
      "https://other.example/robots.txt": new Response("User-agent: *\nDisallow: /.well-known/\n"),
      [final]: text("Contact: mailto:sec@other.example"),
    });
    expect(requested).not.toContain(final);
    expect(txt).toHaveLength(0);
  });

  test("a page linked from a home page off the lead's site does not follow a redirect off that site", async () => {
    const routes: Record<string, Reply> = {
      "https://acme.io/robots.txt": new Response("", { status: 404 }),
      "https://acme.io/": html('<title>Acme</title><p>home</p><a href="/security">Security</a>'),
      "https://acme.io/security": new Response(null, {
        status: 301,
        headers: { location: "https://other.example/security" },
      }),
      "https://other.example/security": html(await fixture("security.html")),
    };
    const { fetch, requested } = router(routes);
    const out = await enrichPages(
      { domain: "acme.example", baseUrl: "https://acme.io/" },
      ctxOf(fetch),
    );
    expect(requested).not.toContain("https://other.example/security");
    expect(out.pages.some((p) => p.url.startsWith("https://other.example"))).toBe(false);
  });
});

describe("jobs", () => {
  const jobsPayload = {
    domain: "acme.example",
    name: "Acme Example",
    careersLinks: ["https://boards.greenhouse.io/acmeexample"],
  };

  test("finds greenhouse board from a careers link and extracts keywords", async () => {
    const { fetch, requested } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": json(
        await fixture("greenhouse.json"),
      ),
    });
    const out = await enrichJobs(jobsPayload, ctxOf(fetch));
    expect(STEPS.enrich_jobs.result.safeParse(out).success).toBe(true);
    const posts = ofType(out.signals, "job_post");
    expect(posts.map((s) => s.value)).toEqual([
      {
        board: "greenhouse",
        title: "Senior DevOps Engineer",
        location: "Remote - Example Land",
        keywords: ["SOC 2", "DevOps", "Kubernetes", "Terraform", "AWS"],
      },
      { board: "greenhouse", title: "Account Executive", location: "Exampleville", keywords: [] },
    ]);
    expect(posts[0]?.strength).toBe("strong");
    expect(requested.length).toBeLessThanOrEqual(12);
  });

  test("a job post links to the posting, not the board", async () => {
    const { fetch } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": json(
        await fixture("greenhouse.json"),
      ),
    });
    const out = await enrichJobs(jobsPayload, ctxOf(fetch));
    expect(ofType(out.signals, "job_post").map((s) => s.url)).toEqual([
      "https://boards.greenhouse.io/acmeexample/jobs/1",
      "https://boards.greenhouse.io/acmeexample",
    ]);
    expect(ofType(out.signals, "job_post")[0]?.evidence).toBe(
      "greenhouse board acmeexample, linked from the site",
    );
  });

  test("a posting URL that is not http(s) falls back to the board page", async () => {
    const body = JSON.stringify({
      jobs: [{ title: "Engineer", absolute_url: "javascript:alert(1)", content: "" }],
    });
    const { fetch } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": json(body),
    });
    const out = await enrichJobs(jobsPayload, ctxOf(fetch));
    expect(ofType(out.signals, "job_post").map((s) => s.url)).toEqual([
      "https://boards.greenhouse.io/acmeexample",
    ]);
  });

  const GH = "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true";
  const LEVER = "https://api.lever.co/v0/postings/acme?mode=json";
  const ASHBY = "https://api.ashbyhq.com/posting-api/job-board/acme";
  const WORKABLE = "https://apply.workable.com/api/v1/widget/accounts/acme";
  const guessed = { ...jobsPayload, careersLinks: [] };
  const elsewhere = async (name: string, site = "other.example") =>
    (await fixture(name)).replaceAll("acme.example", site);

  test("a guessed-slug job post says so in its evidence", async () => {
    const { fetch } = router({
      [LEVER]: json(await fixture("lever-board.json")),
      [ASHBY]: json(await fixture("ashby-board.json")),
      [WORKABLE]: json(await fixture("workable-account.json")),
    });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post").map((s) => [s.url, s.evidence])).toEqual([
      [
        "https://jobs.lever.co/acme/sre-1",
        "lever board acme, slug guessed from the name, links the company's site",
      ],
      [
        "https://jobs.lever.co/acme/fin-2",
        "lever board acme, slug guessed from the name, links the company's site",
      ],
      [
        "https://jobs.ashbyhq.com/acme/sec-1",
        "ashby board acme, slug guessed from the name, links the company's site",
      ],
      [
        "https://jobs.ashbyhq.com/acme/eng-2",
        "ashby board acme, slug guessed from the name, links the company's site",
      ],
      [
        "https://apply.workable.com/acme/j/plat1",
        "workable board acme, slug guessed from the name, links the company's site",
      ],
      [
        "https://apply.workable.com/acme/j/off2",
        "workable board acme, slug guessed from the name, links the company's site",
      ],
    ]);
  });

  test("reads lever, ashby and workable boards from guessed slugs", async () => {
    const { fetch } = router({
      [LEVER]: json(await fixture("lever-board.json")),
      [ASHBY]: json(await fixture("ashby-board.json")),
      [WORKABLE]: json(await fixture("workable-account.json")),
    });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    const posts = ofType(out.signals, "job_post");
    expect(posts.map((s) => [s.value.board, s.value.title, s.value.keywords])).toEqual([
      ["lever", "Site Reliability Engineer", ["ISO 27001", "SRE", "GCP", "Azure", "GDPR"]],
      ["lever", "Finance Associate", []],
      ["ashby", "Security Engineer", ["security", "compliance"]],
      ["ashby", "Fullstack Engineer", []],
      ["workable", "Platform Engineer", ["platform"]],
      ["workable", "Office Manager", []],
    ]);
    expect(posts[0]?.strength).toBe("medium");
    expect(posts[4]?.value.location).toBe("Exampleville Exampleland");
  });

  test("a guessed greenhouse board whose jobs sit on the lead's site counts", async () => {
    const { fetch } = router({ [GH]: json(await fixture("greenhouse-board.json")) });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    const posts = ofType(out.signals, "job_post");
    expect(posts.map((s) => s.value.title)).toEqual([
      "Senior DevOps Engineer",
      "Account Executive",
    ]);
    expect(posts[0]?.strength).toBe("medium");
    expect(posts[0]?.evidence).toBe(
      "greenhouse board acme, slug guessed from the name, links the company's site",
    );
  });

  test("a guessed greenhouse board whose jobs sit on greenhouse is dropped", async () => {
    const logs: string[] = [];
    const { fetch } = router({ [GH]: json(await fixture("greenhouse.json")) });
    const out = await enrichJobs(guessed, ctxOf(fetch, { log: (m: string) => logs.push(m) }));
    expect(ofType(out.signals, "job_post")).toEqual([]);
    expect(logs.some((l) => l.endsWith("dropped"))).toBe(true);
  });

  test("a guessed greenhouse board whose jobs sit on another company's site is dropped", async () => {
    const { fetch } = router({ [GH]: json(await elsewhere("greenhouse-board.json")) });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post")).toEqual([]);
  });

  test("a guessed lever board whose postings link the lead's site counts", async () => {
    const { fetch } = router({ [LEVER]: json(await fixture("lever-board.json")) });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post").map((s) => s.value.board)).toEqual(["lever", "lever"]);
  });

  test("a guessed ashby board whose descriptions link the lead's site counts", async () => {
    const { fetch } = router({ [ASHBY]: json(await fixture("ashby-board.json")) });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post").map((s) => s.value.board)).toEqual(["ashby", "ashby"]);
  });

  test("a guessed workable board whose account description links the lead's site counts", async () => {
    const { fetch } = router({ [WORKABLE]: json(await fixture("workable-account.json")) });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post").map((s) => s.value.board)).toEqual([
      "workable",
      "workable",
    ]);

    const bare = JSON.parse(await fixture("workable-account.json"));
    bare.description = null;
    const none = await enrichJobs(
      guessed,
      ctxOf(router({ [WORKABLE]: json(JSON.stringify(bare)) }).fetch),
    );
    expect(ofType(none.signals, "job_post")).toEqual([]);
  });

  test("a guessed board linking the brand on another TLD is dropped", async () => {
    const { fetch } = router({ [LEVER]: json(await elsewhere("lever-board.json", "acme.com.au")) });
    const out = await enrichJobs(
      { domain: "acme.com", name: "Acme", careersLinks: [] },
      ctxOf(fetch),
    );
    expect(ofType(out.signals, "job_post")).toEqual([]);
  });

  test("a board linking a subdomain of the lead counts", async () => {
    const body = (await fixture("ashby-board.json")).replaceAll(
      "https://acme.example/readme",
      "https://careers.acme.example/",
    );
    const { fetch } = router({ [ASHBY]: json(body) });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post")).toHaveLength(2);
  });

  test("a slug linked for greenhouse is checked like a guess on lever", async () => {
    const { fetch } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": json(
        await fixture("greenhouse.json"),
      ),
      "https://api.lever.co/v0/postings/acmeexample?mode=json": json(
        await elsewhere("lever-board.json"),
      ),
    });
    const out = await enrichJobs(jobsPayload, ctxOf(fetch));
    const posts = ofType(out.signals, "job_post");
    expect(posts.map((s) => [s.value.board, s.strength])).toEqual([
      ["greenhouse", "strong"],
      ["greenhouse", "strong"],
    ]);
  });

  test("a slug the site links on two boards counts on both without the check", async () => {
    const lever = JSON.parse(await fixture("lever-board.json")).map((j: object) => ({
      ...j,
      description: "",
      additional: "",
    }));
    const { fetch } = router({
      "https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true": json(
        await fixture("greenhouse.json"),
      ),
      [LEVER]: json(JSON.stringify(lever)),
    });
    const out = await enrichJobs(
      {
        ...jobsPayload,
        careersLinks: ["https://boards.greenhouse.io/acme", "https://jobs.lever.co/acme"],
      },
      ctxOf(fetch),
    );
    expect(ofType(out.signals, "job_post").map((s) => [s.value.board, s.strength])).toEqual([
      ["greenhouse", "strong"],
      ["greenhouse", "strong"],
      ["lever", "strong"],
      ["lever", "strong"],
    ]);
  });

  test("a board linking a look-alike host is dropped", async () => {
    const { fetch } = router({
      [ASHBY]: json(await elsewhere("ashby-board.json", "acme.example.evil.io")),
    });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post")).toEqual([]);
  });

  test("a bare link followed by punctuation still counts", async () => {
    const bare = JSON.parse(await fixture("workable-account.json"));
    bare.description = "<p>Visit https://acme.example, today.</p>";
    const { fetch } = router({ [WORKABLE]: json(JSON.stringify(bare)) });
    const out = await enrichJobs(guessed, ctxOf(fetch));
    expect(ofType(out.signals, "job_post")).toHaveLength(2);
  });

  test("an empty board is skipped without a dropped line", async () => {
    const logs: string[] = [];
    const { fetch } = router({ [GH]: json(JSON.stringify({ jobs: [] })) });
    await enrichJobs(guessed, ctxOf(fetch, { log: (m: string) => logs.push(m) }));
    expect(logs.some((l) => l.endsWith("dropped"))).toBe(false);
  });

  test("tolerates boards that 404 or fail", async () => {
    const logs: string[] = [];
    const { fetch } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": new Response(
        "boom",
        { status: 500 },
      ),
      "https://api.lever.co/v0/postings/acmeexample?mode=json": json(
        await fixture("lever-board.json"),
      ),
    });
    const out = await enrichJobs(jobsPayload, ctxOf(fetch, { log: (m: string) => logs.push(m) }));
    expect(ofType(out.signals, "job_post").map((s) => s.value.board)).toEqual(["lever", "lever"]);
    expect(logs.some((l) => l.includes("HTTP 500"))).toBe(true);
  });

  test("an oversized board is skipped and logged", async () => {
    const logs: string[] = [];
    const huge = JSON.stringify({ jobs: [{ title: "x", content: "y".repeat(9 * 1024 * 1024) }] });
    const { fetch } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": json(huge),
    });
    const out = await enrichJobs(jobsPayload, ctxOf(fetch, { log: (m: string) => logs.push(m) }));
    expect(out.signals).toEqual([]);
    expect(logs.some((l) => l.includes("over"))).toBe(true);
  });

  test("EU lever links use the EU API and ISO27001 matches", async () => {
    const body = JSON.stringify([{ text: "Engineer", descriptionPlain: "ISO27001 audits" }]);
    const { fetch } = router({
      "https://api.eu.lever.co/v0/postings/acmeeu?mode=json": json(body),
    });
    const out = await enrichJobs(
      { ...jobsPayload, careersLinks: ["https://jobs.eu.lever.co/acmeeu"] },
      ctxOf(fetch),
    );
    expect(ofType(out.signals, "job_post").map((s) => s.value.keywords)).toEqual([["ISO 27001"]]);
  });

  test("caps job posts at 200", async () => {
    const many = JSON.stringify({
      jobs: Array.from({ length: 300 }, (_, i) => ({ id: i, title: `Role ${i}`, content: "" })),
    });
    const { fetch, requested } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": json(many),
    });
    const out = await enrichJobs(jobsPayload, ctxOf(fetch));
    expect(out.signals).toHaveLength(200);
    expect(requested.some((u) => u.includes("lever.co"))).toBe(false);
  });
});

describe("github", () => {
  const api = "https://api.github.com";
  const ghPayload = {
    domain: "acme.example",
    name: "Acme Example",
    githubLinks: ["https://github.com/acme-example-org"],
  };
  const env = { WILLY_GITHUB_TOKEN: "test-token" };

  async function ghRoutes(): Promise<Record<string, Reply>> {
    return {
      [`${api}/orgs/acme-example-org`]: json(await fixture("github-org.json")),
      [`${api}/orgs/acme-example-org/repos?sort=pushed&per_page=10`]: json(
        await fixture("github-repos.json"),
      ),
      [`${api}/repos/acme-example-org/api/contents/`]: json(
        await fixture("github-contents-api.json"),
      ),
      [`${api}/repos/acme-example-org/web/contents/`]: json(
        await fixture("github-contents-web.json"),
      ),
      [`${api}/repos/acme-example-org/infra/contents/`]: json(
        await fixture("github-contents-infra.json"),
      ),
    };
  }

  test("finds org, languages and infra files", async () => {
    const seen: Headers[] = [];
    const routes = await ghRoutes();
    const inner = router(routes);
    const fetchSpy = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(init?.headers as Headers);
      return inner.fetch(input, init);
    }) as typeof fetch;
    const out = await enrichGithub(ghPayload, ctxOf(fetchSpy, { env }));
    expect(STEPS.enrich_github.result.safeParse(out).success).toBe(true);
    expect(ofType(out.signals, "github_org").map((s) => s.value)).toEqual([
      { login: "acme-example-org", publicRepos: 12, languages: ["Go", "TypeScript"] },
    ]);
    expect(ofType(out.signals, "infra_file").map((s) => s.value)).toEqual([
      { repo: "api", path: "Dockerfile", kind: "dockerfile" },
      { repo: "api", path: "k8s", kind: "kubernetes" },
      { repo: "web", path: "vercel.json", kind: "vercel" },
      { repo: "infra", path: "main.tf", kind: "terraform" },
      { repo: "infra", path: "compose.yaml", kind: "compose" },
      { repo: "infra", path: "Chart.yaml", kind: "helm" },
    ]);
    expect(inner.requested.some((u) => u.includes("/repos/acme-example-org/docs/"))).toBe(false);
    expect(seen[0]?.get("Authorization")).toBe("Bearer test-token");
    expect(seen[0]?.get("Accept")).toBe("application/vnd.github+json");
    expect(seen[0]?.get("X-GitHub-Api-Version")).toBe("2022-11-28");
  });

  test("strength follows whether the org's blog matches the company site", async () => {
    const strength = async (blog: string, links: string[]) => {
      const routes = await ghRoutes();
      routes[`${api}/orgs/acme-example-org`] = json(
        JSON.stringify({ login: "acme-example-org", public_repos: 1, blog }),
      );
      const out = await enrichGithub(
        { ...ghPayload, githubLinks: links },
        ctxOf(router(routes).fetch, { env }),
      );
      return ofType(out.signals, "github_org")[0]?.strength;
    };
    const link = ["https://github.com/acme-example-org"];
    expect(await strength("https://acme.example/about", link)).toBe("strong");
    expect(await strength("https://elsewhere.example", link)).toBe("medium");
    expect(await strength("", [])).toBeUndefined();
  });

  test("a guessed org with no matching blog is weak and directories need the right type", async () => {
    const routes = await ghRoutes();
    routes[`${api}/orgs/acme`] = json(JSON.stringify({ login: "acme", public_repos: 1 }));
    routes[`${api}/orgs/acme/repos?sort=pushed&per_page=10`] = json(
      JSON.stringify([{ name: "r", language: null }]),
    );
    routes[`${api}/repos/acme/r/contents/`] = json(
      JSON.stringify([
        { name: "k8s", type: "file" },
        { name: "helm", type: "dir" },
      ]),
    );
    const out = await enrichGithub(
      { ...ghPayload, githubLinks: [] },
      ctxOf(router(routes).fetch, { env }),
    );
    expect(ofType(out.signals, "github_org")[0]?.strength).toBe("weak");
    expect(ofType(out.signals, "infra_file").map((s) => s.value.kind)).toEqual(["helm"]);
  });

  test("without an org returns no signals", async () => {
    const { fetch } = router({});
    const out = await enrichGithub({ ...ghPayload, githubLinks: [] }, ctxOf(fetch, { env }));
    expect(out.signals).toEqual([]);
  });

  const limited = (status: number, headers: Record<string, string>) =>
    router({ [`${api}/orgs/acme-example-org`]: new Response("{}", { status, headers }) }).fetch;

  const quotaOf = async (fetch: typeof globalThis.fetch) => {
    const err = await enrichGithub(ghPayload, ctxOf(fetch, { env })).catch((e) => e);
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect(err.capability).toBe("cred:github");
    expect(err.message).not.toContain("test-token");
    return err as QuotaExhausted;
  };

  test("a rate limit with retry-after pauses cred:github for those seconds", async () => {
    const before = Date.now();
    const err = await quotaOf(
      limited(403, {
        "x-ratelimit-remaining": "0",
        "retry-after": "120",
        "x-ratelimit-reset": "1",
      }),
    );
    const at = err.opts.retryAfter?.getTime() ?? 0;
    expect(at).toBeGreaterThanOrEqual(before + 120_000);
    expect(at).toBeLessThanOrEqual(Date.now() + 120_000);
  });

  test("a rate limit with x-ratelimit-reset pauses cred:github until that epoch second", async () => {
    const reset = Math.floor(Date.now() / 1000) + 600;
    const err = await quotaOf(
      limited(429, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) }),
    );
    expect(err.opts.retryAfter).toEqual(new Date(reset * 1000));
  });

  test("a secondary limit with only retry-after pauses cred:github", async () => {
    const err = await quotaOf(limited(403, { "retry-after": "60" }));
    expect(err.opts.retryAfter).toBeInstanceOf(Date);
  });

  test("a rate limit with no time leaves the pause to the default backoff", async () => {
    const err = await quotaOf(limited(403, { "x-ratelimit-remaining": "0" }));
    expect(err.opts.retryAfter).toBeUndefined();
  });

  test("a 401 reports the key rejected", async () => {
    const err = await quotaOf(limited(401, {}));
    expect(err.opts.rejectedKey).toBe(true);
  });

  test("a plain 403 stays an ordinary failure", async () => {
    const err = await enrichGithub(ghPayload, ctxOf(limited(403, {}), { env })).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(QuotaExhausted);
  });
});

describe("robots rules", () => {
  const allows = async (file: string, path: string) =>
    ruleAllows(parseRobots(await fixture(file)), path);

  test("the willy group wins over *, longest match wins, wildcards and $ work", async () => {
    expect(await allows("robots-disallow-security.txt", "/security")).toBe(false);
    expect(await allows("robots-disallow-security.txt", "/security/public")).toBe(true);
    expect(await allows("robots-disallow-security.txt", "/security/public/x")).toBe(false);
    expect(await allows("robots-disallow-security.txt", "/private")).toBe(true);
    expect(await allows("robots-allow-all.txt", "/anything")).toBe(true);
  });

  test("falls back to the * group and supports wildcards", () => {
    const rules = parseRobots("User-agent: *\nDisallow: /a*/x$\nAllow: /a1/x$\n");
    expect(ruleAllows(rules, "/a2/x")).toBe(false);
    expect(ruleAllows(rules, "/a2/xy")).toBe(true);
    expect(ruleAllows(rules, "/a1/x")).toBe(true);
  });
});
