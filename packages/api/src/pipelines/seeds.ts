import { DEFAULT_FILTERS, type Filters, TENDER_SELECTION_DEFAULT } from "@willy/shared";
import type { JsonValue, PipelineDoc } from "@willy/shared/engine";
import type { PipelineSeed } from "../engine/seed";
import { FACTS_SCHEMA, FACTS_SYSTEM, factsFindingMap, factsPrompt } from "./prompts/facts";
import {
  RESEARCH_FINDING_MAP,
  RESEARCH_PROMPT,
  RESEARCH_SCHEMA,
  type ResearchService,
  researchSystem,
} from "./prompts/research";
import { TRAITS_FINDING_MAP, TRAITS_PROMPT, TRAITS_SCHEMA, TRAITS_SYSTEM } from "./prompts/traits";

/** The Manual pipeline: a click adds the rows it carries as companies. */
const manual: PipelineSeed = {
  slug: "manual",
  build: () => ({
    name: "Manual",
    doc: {
      nodes: [
        { id: "click", type: "click", config: {}, position: { x: 0, y: 0 } },
        { id: "manual", type: "manual", config: {}, position: { x: 240, y: 0 } },
      ],
      edges: [{ from: { node: "click", port: "out" }, to: { node: "manual", port: "in" } }],
    },
  }),
};

const kindOf = (v: JsonValue) => (Array.isArray(v) ? "array" : v === null ? "null" : typeof v);

/** A JSON value as CEL source; a map of mixed value types wraps each value in dyn(). */
function literal(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(literal).join(", ")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const entries = Object.entries(value);
  const mixed = new Set(entries.map(([, v]) => kindOf(v))).size > 1;
  const body = entries.map(
    ([k, v]) => `${JSON.stringify(k)}: ${mixed ? `dyn(${literal(v)})` : literal(v)}`,
  );
  return `{${body.join(", ")}}`;
}

interface SourcePipeline {
  slug: string;
  name: string;
  tool: string;
  everyMinutes: number;
  input: Record<string, JsonValue>;
}

const DAILY = 1440;

const YC_FILTERS: Filters = {
  ...DEFAULT_FILTERS,
  regionsInclude: [
    "Europe",
    "United States of America",
    "America / Canada",
    "Canada",
    "Remote",
    "Fully Remote",
    "Partly Remote",
  ],
  maxAgeDays: 730,
};

const SOURCE_PIPELINES: SourcePipeline[] = [
  {
    slug: "yc",
    name: "YC directory",
    tool: "source.yc",
    everyMinutes: DAILY,
    input: { filters: YC_FILTERS },
  },
  {
    slug: "show-hn",
    name: "Show HN",
    tool: "source.hn",
    everyMinutes: DAILY,
    input: { mode: "show_hn", filters: DEFAULT_FILTERS },
  },
  {
    slug: "hn-hiring",
    name: "HN Who is hiring",
    tool: "source.hn",
    everyMinutes: DAILY,
    input: { mode: "who_is_hiring", filters: DEFAULT_FILTERS },
  },
  {
    slug: "europeanremote",
    name: "EuropeanRemote",
    tool: "source.list",
    everyMinutes: 10_080,
    input: {
      url: "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
      format: "markdown",
      columns: {
        name: "Company",
        domain: "Company",
        country: "Headquarters",
        tags: "Tech stack",
      },
      extraColumns: ["Domain", "Work mode", "Hiring now"],
      resolver: "europeanremote",
      filters: DEFAULT_FILTERS,
    },
  },
  {
    slug: "eu-govtech",
    name: "EU GovTech catalogue",
    tool: "source.list",
    everyMinutes: DAILY,
    input: {
      url: "https://interoperable-europe.ec.europa.eu/sites/default/files/custom-page/attachment/2026-09/catalogue-of-eu-govtech-companies_dataset.csv",
      format: "csv",
      columns: { name: "Name", domain: "Website", status: "Status" },
      extraColumns: [
        "Status",
        "Size (staff)",
        "Founding Year",
        "Geographical Coverage - Country 1",
      ],
      filters: DEFAULT_FILTERS,
    },
  },
  {
    slug: "ted",
    name: "TED (RO, GR, IE)",
    tool: "source.ted",
    everyMinutes: DAILY,
    input: { ...TENDER_SELECTION_DEFAULT, countries: ["RO", "GR", "IE"] },
  },
  {
    slug: "uk-fts",
    name: "UK Find a Tender",
    tool: "source.uk_fts",
    everyMinutes: DAILY,
    input: { ...TENDER_SELECTION_DEFAULT },
  },
  {
    slug: "uk-cf",
    name: "UK Contracts Finder",
    tool: "source.uk_cf",
    everyMinutes: DAILY,
    input: { ...TENDER_SELECTION_DEFAULT },
  },
];

/** A scheduled source as a pipeline: a cron that starts off and a click, each feeding one source node. */
const sourcePipeline = (s: SourcePipeline): PipelineSeed => ({
  slug: s.slug,
  build: () => {
    const input = Object.fromEntries(Object.entries(s.input).map(([k, v]) => [k, literal(v)]));
    const nodes: PipelineDoc["nodes"] = [
      {
        id: "cron",
        type: "cron",
        config: { everyMinutes: s.everyMinutes, enabled: false },
        position: { x: 0, y: 0 },
      },
      { id: "click", type: "click", config: {}, position: { x: 0, y: 120 } },
      {
        id: "source",
        type: "source",
        config: { tool: s.tool, input, maxNew: 200 },
        position: { x: 240, y: 60 },
      },
    ];
    const edges: PipelineDoc["edges"] = [
      { from: { node: "cron", port: "out" }, to: { node: "source", port: "in" } },
      { from: { node: "click", port: "out" }, to: { node: "source", port: "in" } },
    ];
    return { name: s.name, doc: { nodes, edges } };
  },
});

type IdOf = (slug: string) => string;
type Nodes = PipelineDoc["nodes"];
type Edges = PipelineDoc["edges"];

const at = (x: number, y: number) => ({ x, y });
const link = (from: string, to: string, port = "out"): Edges[number] => ({
  from: { node: from, port },
  to: { node: to, port: "in" },
});
const tool = (id: string, name: string, input: Record<string, string>, x: number, y: number) => ({
  id,
  type: "tool",
  config: { tool: name, input },
  position: at(x, y),
});
const subscribe = (outputs: { slug: string; nodeId: string }[], idOf: IdOf) => ({
  id: "start",
  type: "subscribe",
  config: {
    outputs: outputs.map((o) => ({ pipelineId: idOf(o.slug), nodeId: o.nodeId })),
  },
  position: at(0, 0),
});

const DOMAIN = "entity.domain";
const NAME = "entity.name";
/** Whether the view's `kind` is a map whose `key` is a list, whatever value a person entered. */
const VIEW_LIST = (kind: string, key: string) =>
  `"${kind}" in view && type(view["${kind}"]) == map && "${key}" in view["${kind}"] && type(view["${kind}"].${key}) == list`;
const LINKS = (key: string) => `${VIEW_LIST("site.links", key)} ? view["site.links"].${key} : []`;
const FOUND = (node: string, kind: string) =>
  `results["${node}"].findings.filter(f, f.kind == "${kind}")`;
const PAGE_LINKS = (key: string) => `${FOUND("pages", "site.links")}[0].value.${key}`;

/** Runs on every company a source or the Manual pipeline emits: DNS and the site, then the pages and what they point to. */
const enrich: PipelineSeed = {
  slug: "enrich",
  build: (idOf) => {
    const sources = [
      ...SOURCE_PIPELINES.map((s) => ({ slug: s.slug, nodeId: "source" })),
      { slug: "manual", nodeId: "manual" },
    ];
    const nodes: Nodes = [
      subscribe(sources, idOf),
      tool("dns", "enrich.dns", { domain: DOMAIN }, 240, 0),
      tool("http", "enrich.http", { domain: DOMAIN }, 240, 120),
      {
        id: "site",
        type: "branch",
        config: { condition: `size(${FOUND("http", "site.final_url")}) > 0` },
        position: at(480, 120),
      },
      tool(
        "pages",
        "enrich.pages",
        { domain: DOMAIN, baseUrl: `${FOUND("http", "site.final_url")}[0].value` },
        720,
        120,
      ),
      tool("subdomains", "enrich.subdomains", { domain: DOMAIN }, 960, 0),
      tool(
        "jobs",
        "enrich.jobs",
        { domain: DOMAIN, name: NAME, careersLinks: PAGE_LINKS("careers") },
        960,
        120,
      ),
      tool(
        "status",
        "enrich.status",
        { domain: DOMAIN, name: NAME, statusLinks: PAGE_LINKS("status") },
        960,
        240,
      ),
      tool("wikidata", "facts.wikidata", { domain: DOMAIN }, 240, 240),
      { id: "output", type: "output", config: {}, position: at(1200, 180) },
    ];
    const edges: Edges = [
      link("start", "dns"),
      link("start", "http"),
      link("http", "site"),
      link("site", "pages", "true"),
      link("site", "output", "false"),
      link("dns", "output"),
      link("start", "wikidata"),
      link("wikidata", "output"),
      ...["subdomains", "jobs", "status"].flatMap((id) => [link("pages", id), link(id, "output")]),
    ];
    return { name: "Enrich and facts", doc: { nodes, edges } };
  },
};

/** Looks up the GitHub organization of a company that links to one. */
const github: PipelineSeed = {
  slug: "github",
  build: (idOf) => ({
    name: "GitHub",
    doc: {
      nodes: [
        subscribe([{ slug: "enrich", nodeId: "output" }], idOf),
        {
          id: "linked",
          type: "branch",
          config: {
            condition: `${VIEW_LIST("site.links", "github")} && size(view["site.links"].github) > 0`,
          },
          position: at(240, 0),
        },
        tool(
          "github",
          "enrich.github",
          { domain: DOMAIN, name: NAME, githubLinks: LINKS("github") },
          480,
          0,
        ),
      ],
      edges: [link("start", "linked"), link("linked", "github", "true")],
    },
  }),
};

/** Reads a company's feeds and finds the Hacker News stories that link to it. */
const posts: PipelineSeed = {
  slug: "posts",
  build: (idOf) => ({
    name: "Posts",
    doc: {
      nodes: [
        subscribe([{ slug: "enrich", nodeId: "output" }], idOf),
        tool(
          "feeds",
          "posts.feeds",
          {
            domain: DOMAIN,
            feeds: `${VIEW_LIST("site.feeds", "items")} ? view["site.feeds"].items : []`,
          },
          240,
          0,
        ),
        tool("hn", "posts.hn", { domain: DOMAIN }, 240, 120),
      ],
      edges: [link("start", "feeds"), link("start", "hn")],
    },
  }),
};

const READER_CONNECTORS = [
  "llm:ollama:qwen3:14b",
  "llm:ollama:qwen3:32b",
  "llm:anthropic:claude-sonnet-5-5",
  "llm:deepseek:deepseek-flash",
];
const RESEARCH_CONNECTORS = [
  "llm:anthropic:claude-sonnet-5-5:search",
  "llm:deepseek:deepseek-flash:search",
  "llm:ollama:qwen3:14b",
  "llm:ollama:qwen3:32b",
];

const llm = (id: string, config: Record<string, JsonValue>, x: number, y: number) => ({
  id,
  type: "llm",
  config,
  position: at(x, y),
});
const branch = (id: string, condition: string, x: number, y: number) => ({
  id,
  type: "branch",
  config: { condition },
  position: at(x, y),
});
const output = (x: number, y: number) => ({
  id: "output",
  type: "output",
  config: {},
  position: at(x, y),
});

/** The documents block of a tool's `findings[0].value.items`, one `<document url="…">` per item. */
const documents = (node: string, text: string) =>
  `results["${node}"].findings[0].value.items.map(d, "<document url=\\"" + d.url + "\\">\\n" + ${text} + "\\n</document>")`;

const HAS_ITEMS = (node: string) =>
  `size(results["${node}"].findings) > 0 && size(results["${node}"].findings[0].value.items) > 0`;

const QUERY = `'"' + (size(entity.name) > 28 ? entity.name.substring(0, 28) : entity.name) + '" ' + (size(entity.domain) > 40 ? entity.domain.substring(0, 40) : entity.domain) + ' company employees headquarters founded'`;

const factsReader = (producer: string, docs: string) => ({
  connectors: READER_CONNECTORS,
  system: FACTS_SYSTEM,
  prompt: factsPrompt(docs),
  outputSchema: FACTS_SCHEMA,
  findingMap: factsFindingMap(producer),
});

/** Reads the facts of a company out of its web search results and its site's pages. */
const factsRead: PipelineSeed = {
  slug: "facts-read",
  build: (idOf) => ({
    name: "Facts from search and pages",
    doc: {
      nodes: [
        subscribe([{ slug: "enrich", nodeId: "output" }], idOf),
        tool(
          "search",
          "web.search",
          { query: QUERY, maxResults: "5", excludeDomains: "[entity.domain]" },
          240,
          0,
        ),
        branch("found", HAS_ITEMS("search"), 480, 0),
        llm(
          "read_search",
          factsReader("search_read", documents("search", "(d.text == null ? d.snippet : d.text)")),
          720,
          0,
        ),
        branch("site", '"site.final_url" in view', 240, 180),
        tool(
          "pages",
          "site.pages",
          { domain: DOMAIN, baseUrl: 'view["site.final_url"]' },
          480,
          180,
        ),
        branch("readable", HAS_ITEMS("pages"), 720, 180),
        llm("read_pages", factsReader("pages_read", documents("pages", "d.text")), 960, 180),
        output(1200, 90),
      ],
      edges: [
        link("start", "search"),
        link("search", "found"),
        link("found", "read_search", "true"),
        link("found", "output", "false"),
        link("read_search", "output"),
        link("start", "site"),
        link("site", "pages", "true"),
        link("site", "output", "false"),
        link("pages", "readable"),
        link("readable", "read_pages", "true"),
        link("readable", "output", "false"),
        link("read_pages", "output"),
      ],
    },
  }),
};

/** Turns the leaders the view holds into contacts. */
const leaderContacts: PipelineSeed = {
  slug: "leader-contacts",
  build: (idOf) => ({
    name: "Contacts from leaders",
    doc: {
      nodes: [
        subscribe(
          [
            { slug: "enrich", nodeId: "output" },
            { slug: "facts-read", nodeId: "output" },
          ],
          idOf,
        ),
        { id: "contacts", type: "leader_contacts", config: {}, position: at(240, 0) },
      ],
      edges: [link("start", "contacts")],
    },
  }),
};

/** Sends the companies whose research brief is a month old to be researched again, each at most once a month. */
const researchRefresh: PipelineSeed = {
  slug: "research-refresh",
  build: () => ({
    name: "Research refresh",
    doc: {
      nodes: <Nodes>[
        {
          id: "cron",
          type: "cron",
          config: { everyMinutes: DAILY, enabled: false },
          position: at(0, 0),
        },
        { id: "click", type: "click", config: {}, position: at(0, 120) },
        {
          id: "intake",
          type: "intake",
          config: {
            finding: { kind: "research.brief", olderThanDays: 30 },
            notEmittedWithinDays: 30,
            limit: 100,
          },
          position: at(240, 60),
        },
      ],
      edges: [link("cron", "intake"), link("click", "intake")],
    },
  }),
};

/** Sends the companies whose research brief is newer than their fit to be fitted again. */
const refit: PipelineSeed = {
  slug: "refit",
  build: () => ({
    name: "Refit when research is newer",
    doc: {
      nodes: <Nodes>[
        {
          id: "cron",
          type: "cron",
          config: { everyMinutes: DAILY, enabled: false },
          position: at(0, 0),
        },
        { id: "click", type: "click", config: {}, position: at(0, 120) },
        {
          id: "intake",
          type: "intake",
          config: {
            changedSinceEmitted: "research.brief",
            storedAfterRunOf: { kind: "research.brief", runOf: "fit" },
            limit: 100,
          },
          position: at(240, 60),
        },
      ],
      edges: [link("cron", "intake"), link("click", "intake")],
    },
  }),
};

/** The research pipeline, with one buyer situation per service given: reads the company's site, researches it on the web when the model can search, then answers the traits from the brief. */
export const researchSeed = (services: ResearchService[]): PipelineSeed => ({
  slug: "research",
  build: (idOf) => ({
    name: "Research and traits",
    doc: {
      nodes: [
        subscribe(
          [
            { slug: "enrich", nodeId: "output" },
            { slug: "research-refresh", nodeId: "intake" },
          ],
          idOf,
        ),
        branch("site", '"site.final_url" in view', 240, 0),
        tool("pages", "site.pages", { domain: DOMAIN, baseUrl: 'view["site.final_url"]' }, 480, 0),
        llm(
          "research",
          {
            connectors: RESEARCH_CONNECTORS,
            system: researchSystem(services),
            prompt: RESEARCH_PROMPT,
            outputSchema: RESEARCH_SCHEMA,
            findingMap: RESEARCH_FINDING_MAP,
          },
          720,
          0,
        ),
        llm(
          "traits",
          {
            connectors: READER_CONNECTORS,
            system: TRAITS_SYSTEM,
            prompt: TRAITS_PROMPT,
            outputSchema: TRAITS_SCHEMA,
            findingMap: TRAITS_FINDING_MAP,
          },
          960,
          0,
        ),
        output(1200, 0),
      ],
      edges: [
        link("start", "site"),
        link("site", "pages", "true"),
        link("site", "research", "false"),
        link("pages", "research"),
        link("research", "traits"),
        link("traits", "output"),
      ],
    },
  }),
});

/** Disqualifies every service for a company whose `fact.team_size` count is a number over 200; any other value matches nothing. */
const TOO_LARGE = `"fact.team_size" in view && type(view["fact.team_size"]) == map && "count" in view["fact.team_size"] && type(view["fact.team_size"].count) in [int, uint, double] && view["fact.team_size"].count > 200`;

/** The fit pipeline, with one fit node per service given: after enrichment, after research or by hand, judges each service, ranks them and writes the company's readiness. */
export const fitSeed = (services: { slug: string }[]): PipelineSeed => ({
  slug: "fit",
  build: (idOf) => {
    const fits: Nodes = services.map(({ slug }, i) => ({
      id: `fit-${slug}`,
      type: "fit",
      config: { service: slug, connectors: READER_CONNECTORS },
      position: at(480, i * 120),
    }));
    return {
      name: "Fit and readiness",
      doc: {
        nodes: <Nodes>[
          subscribe(
            [
              { slug: "enrich", nodeId: "output" },
              { slug: "research", nodeId: "output" },
              { slug: "refit", nodeId: "intake" },
            ],
            idOf,
          ),
          { id: "click", type: "click", config: {}, position: at(0, 120) },
          {
            id: "too_large",
            type: "rule",
            config: {
              label: "More than 200 people",
              condition: TOO_LARGE,
              effect: { kind: "disqualify" },
            },
            position: at(240, 0),
          },
          ...fits,
          {
            id: "rank",
            type: "rank",
            config: { weights: { fit: 0.8, rules: 0.2 } },
            position: at(720, 0),
          },
          {
            id: "readiness",
            type: "readiness",
            config: { services: "all" },
            position: at(960, 0),
          },
        ],
        edges: [
          link("start", "too_large"),
          link("click", "too_large"),
          link("too_large", "rank"),
          ...fits.flatMap((fit) => [link("too_large", fit.id), link(fit.id, "rank")]),
          link("rank", "readiness"),
        ],
      },
    };
  },
});

/** willy's default pipelines that need nothing from the database, in seeding order. */
export const PIPELINE_SEEDS: PipelineSeed[] = [
  manual,
  ...SOURCE_PIPELINES.map(sourcePipeline),
  enrich,
  github,
  posts,
  factsRead,
  leaderContacts,
  researchRefresh,
  refit,
];
