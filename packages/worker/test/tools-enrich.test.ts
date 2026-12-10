import { describe, expect, test } from "bun:test";
import { CapabilityUnavailable, type Tool } from "@willy/harness";
import { StepResultSchema, toolCapability } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { type PluginDeps, willyTools } from "../src/plugins";
import type { ToolRunner } from "../src/tools/ctx";
import { html, type Reply, router, run as trafilatura } from "./web-fakes";

const fixture = (name: string) => Bun.file(`${import.meta.dir}/fixtures/tools/${name}`).text();
const signal = new AbortController().signal;
const NOW = new Date("2026-12-01T00:00:00.000Z");
const logs: string[] = [];
const ctx = { signal, log: (msg: string) => void logs.push(msg) };

export const baseConfig = (env: Record<string, string> = {}) =>
  loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t", ...env });

/** A runner answering by binary name with canned stdout. */
const runner =
  (outputs: Record<string, string>): ToolRunner =>
  async (cmd) => ({
    stdout: outputs[cmd] ?? "",
    stderr: "",
    code: 0,
  });

/** Deps with every binary present and the network lookups answering nothing. */
const deps = (over: Partial<PluginDeps> = {}): PluginDeps => ({
  config: baseConfig(),
  spacingMs: 0,
  now: () => NOW,
  probe: async () => true,
  dns: { dnssec: async () => undefined, dmarc: async () => undefined },
  host: { tlsProbe: async () => [], eol: async () => undefined },
  ...over,
});

async function toolOf(name: string, over: Partial<PluginDeps> = {}): Promise<Tool> {
  const tool = (await willyTools(deps(over))).find((t) => t.declaration.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return tool;
}

async function call(name: string, input: Record<string, unknown>, over: Partial<PluginDeps> = {}) {
  const tool = await toolOf(name, over);
  return StepResultSchema.parse(await tool.run(input as never, ctx));
}

const kinds = (out: { findings: { kind: string }[] }) => out.findings.map((f) => f.kind);
const valueAt = (out: { findings: { kind: string; value: unknown }[] }, kind: string) =>
  out.findings.find((f) => f.kind === kind)?.value;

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
  test("a site's pages become page, link, feed, meta and organization findings without page text", async () => {
    const out = await pages(await siteRoutes());
    expect(kinds(out)).toEqual([
      "pages.page",
      "pages.security_txt",
      "pages.robots_disallowed",
      "site.links",
      "site.feeds",
      "site.meta",
      "site.org",
      "jsonld.leaders",
    ]);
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

  test("a site with no organization data answers leaders with an empty list", async () => {
    const out = await pages(await siteRoutes());
    expect(valueAt(out, "jsonld.leaders")).toEqual({ items: [] });
    expect(kinds(out)).not.toContain("jsonld.team_size");
    expect(valueAt(out, "site.org")).toEqual({ items: [] });
  });
});
