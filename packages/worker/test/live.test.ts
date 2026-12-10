import { describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config";
import { enrichDns } from "../src/plugins/enrich/dns";
import { enrichGithub } from "../src/plugins/enrich/github";
import { enrichHttp } from "../src/plugins/enrich/http";
import { enrichJobs } from "../src/plugins/enrich/jobs";
import { enrichPages } from "../src/plugins/enrich/pages";
import { enrichSubdomains } from "../src/plugins/enrich/subdomains";
import { fetchOk } from "../src/plugins/sources/common";
import { STEPS } from "../src/plugins/step-schemas";
import { runTool } from "../src/tools/spawn";

const live = process.env.WILLY_LIVE_TESTS === "1";
const signal = new AbortController().signal;

describe("pinned tools (WILLY_LIVE_TESTS=1)", () => {
  const tools: [string, string][] = [
    ["httpx", "-version"],
    ["dnsx", "-version"],
    ["subfinder", "-version"],
    ["willy-trafilatura", "--version"],
  ];
  for (const [bin, flag] of tools) {
    test.skipIf(!live)(`${bin} reports a version`, async () => {
      const { stdout, stderr } = await runTool(bin, [flag], { signal, timeoutMs: 30_000 });
      expect(`${stdout}${stderr}`).toMatch(/\d+\.\d+/);
    });
  }

  test.skipIf(!live)("trafilatura extracts text from HTML", async () => {
    const html =
      "<html><head><title>Hi</title></head><body><article><p>Hello world, a paragraph about security and trust.</p></article></body></html>";
    const { stdout } = await runTool("willy-trafilatura", [], {
      signal,
      stdin: html,
      timeoutMs: 30_000,
    });
    const out = JSON.parse(stdout);
    expect(out.title).toBe("Hi");
    expect(out.text).toContain("Hello world");
  });

  const ctx = { signal, log: () => {} };
  test.skipIf(!live)(
    "dns enricher passes the job schema on example.com",
    async () => {
      const out = await enrichDns({ domain: "example.com" }, ctx);
      expect(STEPS.enrich_dns.result.safeParse(out).success).toBe(true);
    },
    90_000,
  );
  test.skipIf(!live)(
    "http enricher passes the job schema on example.com",
    async () => {
      const out = await enrichHttp({ domain: "example.com" }, ctx);
      expect(STEPS.enrich_http.result.safeParse(out).success).toBe(true);
    },
    120_000,
  );
  test.skipIf(!live)(
    "subdomain enricher passes the job schema on example.com",
    async () => {
      const out = await enrichSubdomains({ domain: "example.com" }, ctx);
      expect(STEPS.enrich_subdomains.result.safeParse(out).success).toBe(true);
    },
    400_000,
  );
  test.skipIf(!live)(
    "pages enricher passes the job schema on example.com",
    async () => {
      const out = await enrichPages({ domain: "example.com", baseUrl: "https://example.com" }, ctx);
      expect(STEPS.enrich_pages.result.safeParse(out).success).toBe(true);
    },
    60_000,
  );
  test.skipIf(!live)(
    "jobs enricher passes the job schema on a public board",
    async () => {
      const out = await enrichJobs(
        { domain: "ashbyhq.com", name: "Ashby", careersLinks: ["https://jobs.ashbyhq.com/ashby"] },
        ctx,
      );
      expect(STEPS.enrich_jobs.result.safeParse(out).success).toBe(true);
    },
    60_000,
  );
  test.skipIf(!live || !process.env.WILLY_GITHUB_TOKEN)(
    "github enricher passes the job schema on a public org",
    async () => {
      const out = await enrichGithub(
        { domain: "github.com", name: "GitHub", githubLinks: ["https://github.com/github"] },
        ctx,
      );
      expect(STEPS.enrich_github.result.safeParse(out).success).toBe(true);
    },
    60_000,
  );
});

describe("UK tender APIs (WILLY_LIVE_TESTS=1)", () => {
  const since = new Date(Date.now() - 86_400_000).toISOString().slice(0, 19);
  const onePage = async (url: string) => {
    const res = await fetchOk(url, { signal, log: () => {} });
    return ((await res.json()) as { releases: unknown[] }).releases;
  };
  test.skipIf(!live)(
    "FTS answers one page without a key",
    async () => {
      const base = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages";
      expect(await onePage(`${base}?updatedFrom=${since}&stages=tender,award&limit=1`)).toBeArray();
    },
    60_000,
  );
  test.skipIf(!live)(
    "CF answers one page without a key",
    async () => {
      const base = "https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search";
      expect(
        await onePage(`${base}?publishedFrom=${since}&stages=tender,award&limit=1`),
      ).toBeArray();
    },
    60_000,
  );
});
