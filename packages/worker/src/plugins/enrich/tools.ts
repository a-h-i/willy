import type { ToolContext } from "@willy/harness";
import { truncate } from "@willy/shared";
import type { Finding, StepResult } from "@willy/shared/engine";
import { isNonCompanySite } from "@willy/shared/site";
import type { FetchCtx } from "../../net/web";
import type { ToolCtx } from "../../tools/ctx";
import { defineTool, needing, quotaOf, withBinaries } from "../define";
import type { FactoryDeps, ToolFactory } from "../deps";
import { STEPS } from "../step-schemas";
import { underDomain } from "./common";
import { enrichDns, enrichDnsWith } from "./dns";
import { citableUrl, finding, signalsToFindings } from "./findings";
import { enrichGithub } from "./github";
import { enrichHttp, enrichHttpWith } from "./http";
import { enrichJobs } from "./jobs";
import { enrichPages } from "./pages";
import { siteFacts } from "./site-facts";
import { enrichStatus } from "./status";
import { enrichSubdomains, enrichSubdomainsWith } from "./subdomains";

type RunCtx = ToolCtx & FetchCtx;

const nowOf = (deps: FactoryDeps): Date => deps.now?.() ?? new Date();

const runCtx = (deps: FactoryDeps, ctx: ToolContext): RunCtx => ({
  signal: ctx.signal,
  log: ctx.log,
  run: deps.run,
  fetch: deps.fetch,
  spacingMs: deps.spacingMs,
  robots: deps.robots,
});

const apexOf = (domain: string): string => `https://${domain.toLowerCase()}`;

/** Whether the URL is on the domain or on another site that identifies one company. */
function isCompanySite(url: string, domain: string): boolean {
  const host = URL.parse(url)?.hostname.toLowerCase();
  if (!host) return false;
  return underDomain(host, domain.toLowerCase()) || !isNonCompanySite(host);
}

interface SignalTool {
  group: string;
  single?: string[];
  owned?: string[];
}

/** The findings of a step's signals, with the kinds the tool always answers filled in. */
function signalFindings(
  deps: FactoryDeps,
  ctx: ToolContext,
  tool: SignalTool,
  domain: string,
  signals: Parameters<typeof signalsToFindings>[0],
): Finding[] {
  return signalsToFindings(signals, {
    group: tool.group,
    single: tool.single ?? [],
    owned: tool.owned ?? [],
    fallbackUrl: apexOf(domain),
    now: nowOf(deps),
    log: ctx.log,
  });
}

const dnsTool: ToolFactory = needing("enrich.dns", ["dnsx"], (deps) => {
  const enrich = deps.dns ? enrichDnsWith(deps.dns) : enrichDns;
  return defineTool({
    name: "enrich.dns",
    description:
      "Reads a domain's DNS records into mail, DNS host, hosting, email authentication and DNSSEC facts.",
    schema: STEPS.enrich_dns.payload,
    lane: "deterministic",
    run: (input, ctx) =>
      withBinaries("enrich.dns", async () => {
        const out = await enrich({ domain: input.domain }, runCtx(deps, ctx));
        return {
          findings: [
            ...signalFindings(
              deps,
              ctx,
              {
                group: "dns",
                single: ["email_auth", "dnssec"],
                owned: ["mx_provider", "txt_vendor", "dns_host", "cname_target", "hosting"],
              },
              input.domain,
              out.signals,
            ),
            finding(
              "dns.addresses",
              { items: out.addresses },
              { url: apexOf(input.domain) },
              nowOf(deps).toISOString(),
            ),
          ],
        };
      }),
  });
});

const httpTool: ToolFactory = needing("enrich.http", ["httpx"], (deps) => {
  const enrich = deps.host ? enrichHttpWith(deps.host) : enrichHttp;
  return defineTool({
    name: "enrich.http",
    description:
      "Probes a domain's home page for its hosting, CDN, TLS, technologies, security headers and final URL.",
    schema: STEPS.enrich_http.payload,
    lane: "deterministic",
    run: (input, ctx) =>
      withBinaries("enrich.http", async (): Promise<StepResult> => {
        const out = await enrich({ domain: input.domain }, runCtx(deps, ctx));
        const findings = signalFindings(
          deps,
          ctx,
          {
            group: "http",
            owned: [
              "cdn",
              "tls_issuer",
              "tech",
              "hosting",
              "security_headers",
              "tls_host",
              "eol_software",
            ],
          },
          input.domain,
          out.signals,
        );
        if (out.finalUrl !== null && isCompanySite(out.finalUrl, input.domain)) {
          const url = citableUrl(out.finalUrl, apexOf(input.domain));
          findings.push(
            finding("site.final_url", out.finalUrl, { url }, nowOf(deps).toISOString()),
          );
        }
        return { findings };
      }),
  });
});

const pagesTool: ToolFactory = needing("enrich.pages", ["willy-trafilatura"], (deps) =>
  defineTool({
    name: "enrich.pages",
    description:
      "Reads a company's key pages for their links, feeds, metadata, organization data and security.txt.",
    schema: STEPS.enrich_pages.payload,
    lane: "deterministic",
    run: (input, ctx) =>
      withBinaries("enrich.pages", async (): Promise<StepResult> => {
        const out = await enrichPages(input, runCtx(deps, ctx));
        const apex = apexOf(input.domain);
        const seenAt = nowOf(deps).toISOString();
        const at = citableUrl(out.pages[0]?.url ?? input.baseUrl, apex);
        const findings = signalFindings(
          deps,
          ctx,
          { group: "pages", single: ["security_txt"], owned: ["page", "robots_disallowed"] },
          input.domain,
          out.signals,
        );
        findings.push(
          finding("site.links", out.links, { url: at }, seenAt),
          finding("site.feeds", { items: out.feeds }, { url: at }, seenAt),
          finding("site.meta", out.siteMeta, { url: at }, seenAt),
          finding("site.org", { items: out.orgData }, { url: at }, seenAt),
          pagesFinding(out, input, seenAt),
          ...siteFacts(out.orgData, at, seenAt),
        );
        return { findings };
      }),
  }),
);

const DOCUMENT_KINDS = ["home", "about", "team", "careers", "sitemap"];
const MAX_DOCUMENTS = 10;
const DOCUMENT_CHARS = 3000;

/** The `site.pages` finding: the text of the company's home, about, team, careers and sitemap pages, in that order. */
function pagesFinding(
  out: Awaited<ReturnType<typeof enrichPages>>,
  input: { domain: string; baseUrl: string },
  seenAt: string,
) {
  const titles = new Map<string, unknown>();
  for (const s of out.signals) {
    if (s.type === "page") titles.set(s.url, s.value.title);
  }
  const items = out.pages
    .filter((p) => DOCUMENT_KINDS.includes(p.kind) && p.text.trim() !== "")
    .map((p) => ({ ...p, rank: DOCUMENT_KINDS.indexOf(p.kind) }))
    .sort((a, b) => a.rank - b.rank || (a.url < b.url ? -1 : a.url > b.url ? 1 : 0))
    .slice(0, MAX_DOCUMENTS)
    .map((p) => ({
      kind: p.kind,
      url: p.url,
      title: titles.get(p.url) ?? null,
      text: truncate(p.text, DOCUMENT_CHARS),
    }));
  const home = out.pages.find((p) => p.kind === "home")?.url ?? input.baseUrl;
  const url = citableUrl(home, apexOf(input.domain));
  return finding("site.pages", { items }, { url }, seenAt);
}

const sitePagesTool: ToolFactory = needing("site.pages", ["willy-trafilatura"], (deps) =>
  defineTool({
    name: "site.pages",
    description:
      "Reads a company's home, about, team, careers and sitemap pages and returns their text.",
    schema: STEPS.enrich_pages.payload,
    lane: "deterministic",
    run: (input, ctx) =>
      withBinaries("site.pages", async (): Promise<StepResult> => {
        const out = await enrichPages(input, runCtx(deps, ctx));
        return { findings: [pagesFinding(out, input, nowOf(deps).toISOString())] };
      }),
  }),
);

const subdomainsTool: ToolFactory = needing(
  "enrich.subdomains",
  ["subfinder", "dnsx", "httpx"],
  (deps) => {
    const enrich = deps.host ? enrichSubdomainsWith(deps.host) : enrichSubdomains;
    return defineTool({
      name: "enrich.subdomains",
      description:
        "Finds a domain's subdomains and reports their kind, hosting, security headers, TLS and end-of-life software.",
      schema: STEPS.enrich_subdomains.payload,
      lane: "deterministic",
      run: (input, ctx) =>
        withBinaries("enrich.subdomains", async () => {
          const out = await enrich({ domain: input.domain }, runCtx(deps, ctx));
          return {
            findings: signalFindings(
              deps,
              ctx,
              {
                group: "subdomains",
                owned: ["subdomain", "hosting", "security_headers", "tls_host", "eol_software"],
              },
              input.domain,
              out.signals,
            ),
          };
        }),
    });
  },
);

const jobsTool: ToolFactory = (deps) =>
  defineTool({
    name: "enrich.jobs",
    description: "Reads a company's public job boards for its open positions and their keywords.",
    schema: STEPS.enrich_jobs.payload,
    lane: "deterministic",
    run: async (input, ctx) => {
      const out = await enrichJobs(input, runCtx(deps, ctx));
      return {
        findings: signalFindings(
          deps,
          ctx,
          { group: "jobs", owned: ["job_post"] },
          input.domain,
          out.signals,
        ),
      };
    },
  });

const githubTool: ToolFactory = (deps) => {
  const token = deps.config.githubToken;
  if (!token) return { name: "enrich.github", needs: "WILLY_GITHUB_TOKEN" };
  return defineTool({
    name: "enrich.github",
    description:
      "Looks up a company's GitHub organization for its languages and infrastructure files.",
    schema: STEPS.enrich_github.payload,
    lane: "metered_api",
    run: (input, ctx) =>
      quotaOf("enrich.github", async () => {
        const out = await enrichGithub(input, {
          ...runCtx(deps, ctx),
          env: { WILLY_GITHUB_TOKEN: token },
        });
        return {
          findings: signalFindings(
            deps,
            ctx,
            { group: "github", single: ["github_org"], owned: ["infra_file"] },
            input.domain,
            out.signals,
          ),
        };
      }),
  });
};

const statusTool: ToolFactory = (deps) =>
  defineTool({
    name: "enrich.status",
    description: "Reads a company's public status page for its recent incident history.",
    schema: STEPS.enrich_status.payload,
    lane: "deterministic",
    run: async (input, ctx) => {
      const out = await enrichStatus(input, runCtx(deps, ctx));
      return {
        findings: signalFindings(
          deps,
          ctx,
          { group: "status", single: ["status_history"] },
          input.domain,
          out.signals,
        ),
      };
    },
  });

export const siteToolFactories: ToolFactory[] = [sitePagesTool];

export const enrichToolFactories: ToolFactory[] = [
  dnsTool,
  httpTool,
  pagesTool,
  subdomainsTool,
  jobsTool,
  githubTool,
  statusTool,
];
