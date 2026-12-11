import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { CapabilityUnavailable, QuotaExhausted } from "@willy/harness";
import { toolCapability } from "@willy/shared/engine";
import type { ToolRunner } from "../src/tools/ctx";
import { baseConfig, call, kinds, valueAt } from "./tool-helpers";
import { html, json, type Reply, router, run as trafilatura } from "./web-fakes";

const fixture = (name: string) => Bun.file(`${import.meta.dir}/fixtures/tools/${name}`).text();

/** A runner answering by binary name with canned stdout. */
const runner =
  (outputs: Record<string, string>): ToolRunner =>
  async (cmd) => ({
    stdout: outputs[cmd] ?? "",
    stderr: "",
    code: 0,
  });

describe("enrich.dns", () => {
  test("dnsx records become one finding per signal type plus the addresses", async () => {
    const out = await call(
      "enrich.dns",
      { domain: "acme.example" },
      { run: runner({ dnsx: await fixture("dnsx.jsonl") }) },
    );
    expect(kinds(out)).toEqual([
      "dns.mx_provider",
      "dns.txt_vendor",
      "dns.dns_host",
      "dns.cname_target",
      "dns.hosting",
      "dns.email_auth",
      "dns.addresses",
    ]);
    expect(valueAt(out, "dns.mx_provider")).toMatchObject({
      items: [{ provider: "Google Workspace", url: "https://acme.example", strength: "strong" }],
    });
    expect(valueAt(out, "dns.addresses")).toEqual({
      items: [
        { host: "acme.example", ip: "203.0.113.10" },
        { host: "acme.example", ip: "2001:db8::10" },
        { host: "www.acme.example", ip: "198.51.100.7" },
      ],
    });
  });

  test("a single type carries its value and strength, and DNSSEC and DMARC answers are findings", async () => {
    const out = await call(
      "enrich.dns",
      { domain: "acme.example" },
      {
        run: runner({ dnsx: await fixture("dnsx.jsonl") }),
        dns: { dnssec: async () => true, dmarc: async () => ["v=DMARC1; p=reject"] },
      },
    );
    expect(valueAt(out, "dns.dnssec")).toEqual({ signed: true, strength: "strong" });
    expect(valueAt(out, "dns.email_auth")).toMatchObject({ dmarc: "reject" });
  });

  test("a domain with no records answers every owned kind with an empty list", async () => {
    const out = await call("enrich.dns", { domain: "acme.example" }, { run: runner({}) });
    expect(out.findings.map((f) => [f.kind, f.value])).toEqual([
      ["dns.mx_provider", { items: [] }],
      ["dns.txt_vendor", { items: [] }],
      ["dns.dns_host", { items: [] }],
      ["dns.cname_target", { items: [] }],
      ["dns.hosting", { items: [] }],
      ["dns.addresses", { items: [] }],
    ]);
    expect(out.findings[0]?.source.url).toBe("https://acme.example");
  });

  test("a binary that cannot be spawned makes the tool unavailable", async () => {
    const missing: ToolRunner = async () => {
      throw Object.assign(new Error("spawn dnsx ENOENT"), { code: "ENOENT" });
    };
    const err = await call("enrich.dns", { domain: "acme.example" }, { run: missing }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(CapabilityUnavailable);
    expect((err as CapabilityUnavailable).capability).toBe(toolCapability("enrich.dns"));
  });
});

describe("enrich.http", () => {
  test("httpx output becomes list findings and the final url", async () => {
    const out = await call(
      "enrich.http",
      { domain: "acme.example" },
      { run: runner({ httpx: await fixture("httpx.jsonl") }) },
    );
    expect(kinds(out)).toContain("http.tech");
    expect(kinds(out)).toContain("site.final_url");
    expect(valueAt(out, "site.final_url")).toBe("https://app.acme.example/home");
    expect(out.findings.find((f) => f.kind === "site.final_url")?.source.url).toBe(
      "https://app.acme.example/home",
    );
    expect(valueAt(out, "http.tech")).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ name: "Next.js" })]),
    });
  });

  const redirected = (to: string) =>
    JSON.stringify({ url: "https://acme.example", final_url: to, input: "acme.example" });

  test("a domain that redirects to a site that identifies no one company gives no final url", async () => {
    const out = await call(
      "enrich.http",
      { domain: "acme.example" },
      { run: runner({ httpx: redirected("https://www.facebook.com/acme") }) },
    );
    expect(kinds(out)).not.toContain("site.final_url");
  });

  test("a domain that redirects to another company's site keeps that final url", async () => {
    const out = await call(
      "enrich.http",
      { domain: "acme.example" },
      { run: runner({ httpx: redirected("https://acme-group.example/") }) },
    );
    expect(valueAt(out, "site.final_url")).toBe("https://acme-group.example/");
  });

  test("a site that does not answer reports every owned kind empty and no final url", async () => {
    const out = await call("enrich.http", { domain: "acme.example" }, { run: runner({}) });
    expect(kinds(out)).not.toContain("site.final_url");
    expect(out.findings.every((f) => f.kind.startsWith("http."))).toBe(true);
    expect(out.findings.every((f) => JSON.stringify(f.value) === '{"items":[]}')).toBe(true);
    expect(out.findings.length).toBeGreaterThan(0);
  });
});

const webFixture = (name: string) => Bun.file(`${import.meta.dir}/fixtures/web/${name}`).text();

async function siteRoutes(robots = "robots-allow-all.txt"): Promise<Record<string, Reply>> {
  return {
    "https://acme.example/robots.txt": new Response(await webFixture(robots)),
    "https://acme.example/": html(await webFixture("home.html")),
    "https://acme.example/security": html(await webFixture("security.html")),
    "https://acme.example/company/team": html(await webFixture("team.html")),
    "https://acme.example/careers": html(await webFixture("careers.html")),
    "https://acme.example/legal/privacy-policy": html(await webFixture("security.html")),
    "https://status.acme.example/robots.txt": new Response("", { status: 404 }),
    "https://status.acme.example/": html(await webFixture("team.html")),
  };
}

const pagesInput = { domain: "acme.example", baseUrl: "https://acme.example/" };

async function pages(routes: Record<string, Reply>, input: Record<string, unknown> = pagesInput) {
  const { fetch } = router(routes);
  return call("enrich.pages", input, { fetch, run: trafilatura });
}

describe("enrich.pages", () => {
  test("a site's pages become page, link, feed, meta, organization and page text findings", async () => {
    const out = await pages(await siteRoutes());
    expect(kinds(out)).toEqual([
      "pages.page",
      "pages.security_txt",
      "pages.robots_disallowed",
      "site.links",
      "site.feeds",
      "site.meta",
      "site.org",
      "site.pages",
      "jsonld.leaders",
    ]);
    expect(valueAt(out, "site.pages")).toEqual(
      valueAt(await sitePages(await siteRoutes()), "site.pages"),
    );
    expect(valueAt(out, "site.links")).toEqual({
      careers: [
        "https://acme.example/careers",
        "https://boards.greenhouse.io/acmeexample",
        "https://jobs.lever.co/acme-example",
      ],
      github: ["https://github.com/acme-example-org", "https://github.com/acme-other"],
      status: ["https://status.acme.example/"],
    });
    expect(valueAt(out, "pages.page")).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ kind: "security", title: "Security at Acme" }),
      ]),
    });
    expect(out.findings.find((f) => f.kind === "site.links")?.source.url).toBe(
      "https://acme.example/",
    );
    expect(JSON.stringify(out)).not.toContain("Acme example security practices.");
  });

  test("pages that robots.txt forbids are reported, and a clean run reports none", async () => {
    const clean = await pages(await siteRoutes());
    expect(valueAt(clean, "pages.robots_disallowed")).toEqual({ items: [] });
    const out = await pages(await siteRoutes("robots-disallow-security.txt"));
    expect(valueAt(out, "pages.robots_disallowed")).toMatchObject({
      items: [{ path: "/security", strength: "strong" }],
    });
  });

  test("a JSON-LD organization becomes team size, headquarters, founded and leaders findings citing its page", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/company/team"] = html(await webFixture("org-jsonld.html"));
    const out = await pages(routes);
    const team = "https://acme.example/company/team";
    const got = Object.fromEntries(
      out.findings.filter((f) => f.kind.startsWith("jsonld.")).map((f) => [f.kind, f]),
    );
    expect(got["jsonld.team_size"]?.value).toEqual({ count: 50, min: 11, max: 50 });
    expect(got["jsonld.headquarters"]?.value).toEqual({ country: "PT", city: "Lisbon" });
    expect(got["jsonld.founded"]?.value).toEqual({ year: 2019 });
    expect(got["jsonld.leaders"]?.value).toEqual({
      items: [
        { name: "Willy Loman", role: "founder" },
        { name: "Biff Loman", role: "founder" },
      ],
    });
    for (const f of Object.values(got)) expect(f.source.url).toBe(team);
    expect(valueAt(out, "site.org")).toMatchObject({
      items: [{ url: team, foundingDate: "2019-03-01" }],
    });
  });

  test("a NUL in page data is stripped and the result is not refused", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/company/team"] = html(
      (await webFixture("org-jsonld.html")).replace("Willy Loman", "Willy\\u0000 Loman"),
    );
    const out = await pages(routes);
    expect(valueAt(out, "jsonld.leaders")).toMatchObject({
      items: [{ name: "Willy Loman" }, { name: "Biff Loman" }],
    });
    expect(JSON.stringify(out)).not.toContain("\\u0000");
  });

  test("a site with no organization data answers leaders with an empty list", async () => {
    const out = await pages(await siteRoutes());
    expect(valueAt(out, "jsonld.leaders")).toEqual({ items: [] });
    expect(kinds(out)).not.toContain("jsonld.team_size");
    expect(valueAt(out, "site.org")).toEqual({ items: [] });
  });
});

const sitePages = async (routes: Record<string, Reply>) => {
  const { fetch } = router(routes);
  return call("site.pages", pagesInput, { fetch, run: trafilatura });
};

describe("site.pages", () => {
  const read = sitePages;

  test("the home, team and careers pages come as one finding with their text, in document order", async () => {
    const out = await read(await siteRoutes());
    expect(out.findings).toHaveLength(1);
    expect(out.findings[0]?.kind).toBe("site.pages");
    expect(out.findings[0]?.source.url).toBe("https://acme.example/");
    expect(valueAt(out, "site.pages")).toEqual({
      items: [
        {
          kind: "home",
          url: "https://acme.example/",
          title: "Acme Example",
          text: "Acme builds example things.",
        },
        {
          kind: "team",
          url: "https://acme.example/company/team",
          title: "Team",
          text: "Meet Jane Example and John Example.",
        },
        {
          kind: "careers",
          url: "https://acme.example/careers",
          title: "Careers",
          text: "Join Acme.",
        },
      ],
    });
  });

  test("each text is cut to 3000 characters", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/careers"] = html(
      `<html><head><title>Careers</title></head><body><p>${"x".repeat(5000)}</p></body></html>`,
    );
    const items = (valueAt(await read(routes), "site.pages") as { items: { text: string }[] })
      .items;
    expect(items[2]?.text).toHaveLength(3000);
  });

  test("a text cut inside an emoji ends before it, so the result stays valid JSON", async () => {
    const routes = await siteRoutes();
    routes["https://acme.example/careers"] = html(
      `<html><head><title>Careers</title></head><body><p>${"x".repeat(2999)}\u{1F600}tail</p></body></html>`,
    );
    const items = (valueAt(await read(routes), "site.pages") as { items: { text: string }[] })
      .items;
    expect(items[2]?.text).toBe("x".repeat(2999));
    expect(items[2]?.text.isWellFormed()).toBe(true);
  });

  test("at most 10 pages come back, in kind order and then by url", async () => {
    const routes = await siteRoutes();
    const posts = Array.from({ length: 12 }, (_, i) => `https://acme.example/blog/p${i + 10}`);
    routes["https://acme.example/sitemap.xml"] = new Response(
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[...posts]
        .reverse()
        .map((u) => `<url><loc>${u}</loc></url>`)
        .join("")}</urlset>`,
      { headers: { "content-type": "application/xml" } },
    );
    for (const u of posts) routes[u] = html(`<title>${u}</title><p>post ${u}</p>`);
    const items = (
      valueAt(await read(routes), "site.pages") as { items: { kind: string; url: string }[] }
    ).items;
    expect(items.map((i) => i.kind)).toEqual([
      "home",
      "team",
      "careers",
      ...Array(7).fill("sitemap"),
    ]);
    const sitemap = items.filter((i) => i.kind === "sitemap").map((i) => i.url);
    expect(sitemap).toEqual([...sitemap].sort());
  });

  test("a site with no readable page answers with an empty list", async () => {
    const out = await read({
      "https://acme.example/robots.txt": new Response("", { status: 404 }),
    });
    expect(out.findings.map((f) => [f.kind, f.value, f.source.url])).toEqual([
      ["site.pages", { items: [] }, "https://acme.example/"],
    ]);
  });
});

describe("enrich.subdomains", () => {
  test("found subdomains become a list finding with their kind and hosting", async () => {
    const out = await call(
      "enrich.subdomains",
      { domain: "acme.example" },
      {
        run: runner({
          subfinder: await fixture("subfinder.jsonl"),
          httpx: await fixture("httpx-subdomains.jsonl"),
        }),
      },
    );
    expect(kinds(out)).toContain("subdomains.subdomain");
    const items = (
      valueAt(out, "subdomains.subdomain") as { items: { host: string; kind: string }[] }
    ).items;
    expect(items.find((i) => i.host === "status.acme.example")).toMatchObject({
      kind: "status",
      hosting: "Netlify",
      strength: expect.any(String),
    });
  });

  test("a domain with no subdomains answers every owned kind with an empty list", async () => {
    const out = await call("enrich.subdomains", { domain: "acme.example" }, { run: runner({}) });
    expect(out.findings.map((f) => f.kind)).toEqual([
      "subdomains.subdomain",
      "subdomains.hosting",
      "subdomains.security_headers",
      "subdomains.tls_host",
      "subdomains.eol_software",
    ]);
    expect(out.findings.every((f) => JSON.stringify(f.value) === '{"items":[]}')).toBe(true);
  });
});

describe("enrich.jobs", () => {
  const input = {
    domain: "acme.example",
    name: "Acme Example",
    careersLinks: ["https://boards.greenhouse.io/acmeexample"],
  };

  test("job postings become one list finding citing the first posting", async () => {
    const { fetch } = router({
      "https://boards-api.greenhouse.io/v1/boards/acmeexample/jobs?content=true": json(
        await webFixture("greenhouse.json"),
      ),
    });
    const out = await call("enrich.jobs", input, { fetch });
    expect(kinds(out)).toEqual(["jobs.job_post"]);
    expect(valueAt(out, "jobs.job_post")).toMatchObject({
      items: [
        { board: "greenhouse", title: "Senior DevOps Engineer", strength: "strong" },
        { board: "greenhouse", title: "Account Executive" },
      ],
    });
    expect(out.findings[0]?.source.url).toBe("https://boards.greenhouse.io/acmeexample/jobs/1");
  });

  test("no board answers with an empty list", async () => {
    const out = await call("enrich.jobs", input, { fetch: router({}).fetch });
    expect(out.findings.map((f) => [f.kind, f.value, f.source.url])).toEqual([
      ["jobs.job_post", { items: [] }, "https://acme.example"],
    ]);
  });
});

describe("enrich.github", () => {
  const api = "https://api.github.com";
  const input = {
    domain: "acme.example",
    name: "Acme Example",
    githubLinks: ["https://github.com/acme-example-org"],
  };
  const withToken = { config: baseConfig({ WILLY_GITHUB_TOKEN: "ghp_test" }) };

  async function ghRoutes(): Promise<Record<string, Reply>> {
    return {
      [`${api}/orgs/acme-example-org`]: json(await webFixture("github-org.json")),
      [`${api}/orgs/acme-example-org/repos?sort=pushed&per_page=10`]: json(
        await webFixture("github-repos.json"),
      ),
      [`${api}/repos/acme-example-org/api/contents/`]: json(
        await webFixture("github-contents-api.json"),
      ),
      [`${api}/repos/acme-example-org/web/contents/`]: json(
        await webFixture("github-contents-web.json"),
      ),
      [`${api}/repos/acme-example-org/infra/contents/`]: json(
        await webFixture("github-contents-infra.json"),
      ),
    };
  }

  test("the organization is a single finding and its infrastructure files a list", async () => {
    const out = await call("enrich.github", input, {
      ...withToken,
      fetch: router(await ghRoutes()).fetch,
    });
    expect(kinds(out)).toEqual(["github.github_org", "github.infra_file"]);
    expect(valueAt(out, "github.github_org")).toEqual({
      login: "acme-example-org",
      publicRepos: 12,
      languages: ["Go", "TypeScript"],
      strength: expect.any(String),
    });
    expect(out.findings[0]?.source.url).toBe("https://github.com/acme-example-org");
    expect(valueAt(out, "github.infra_file")).toMatchObject({
      items: expect.arrayContaining([
        expect.objectContaining({ repo: "api", path: "Dockerfile", kind: "dockerfile" }),
      ]),
    });
  });

  test("an organization that is not found leaves the infrastructure files answered empty", async () => {
    const out = await call("enrich.github", input, { ...withToken, fetch: router({}).fetch });
    expect(out.findings.map((f) => [f.kind, f.value])).toEqual([
      ["github.infra_file", { items: [] }],
    ]);
  });

  test("a used-up rate limit is the tool's own exhausted quota", async () => {
    const limited = router({
      [`${api}/orgs/acme-example-org`]: () =>
        new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
    });
    const err = await call("enrich.github", input, { ...withToken, fetch: limited.fetch }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(QuotaExhausted);
    expect((err as QuotaExhausted).capability).toBe(toolCapability("enrich.github"));
  });
});

describe("enrich.status", () => {
  const NOW_STATUS = new Date("2026-12-05T12:00:00Z");
  beforeEach(() => setSystemTime(NOW_STATUS));
  afterAll(() => setSystemTime());

  test("a status page's history is one single finding", async () => {
    const host = "status.acme.example";
    const { fetch } = router({
      [`https://${host}/robots.txt`]: new Response("User-agent: *\nDisallow: /api/"),
      [`https://${host}/`]: html("<html><body>Status</body></html>"),
      [`https://${host}/history.rss`]: new Response(
        await Bun.file(`${import.meta.dir}/fixtures/status/statuspage-history.rss`).text(),
        { headers: { "content-type": "application/rss+xml" } },
      ),
    });
    const out = await call(
      "enrich.status",
      { domain: "acme.example", name: "Acme", statusLinks: [`https://${host}`] },
      { fetch },
    );
    expect(kinds(out)).toEqual(["status.status_history"]);
    expect(valueAt(out, "status.status_history")).toMatchObject({
      vendor: "statuspage",
      strength: "strong",
    });
    expect(out.findings[0]?.source.url).toStartWith(`https://${host}`);
  });
});
