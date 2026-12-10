import { DEFAULT_FILTERS, type Filters, TENDER_SELECTION_DEFAULT } from "@willy/shared";
import type { JsonValue, PipelineDoc } from "@willy/shared/engine";
import type { PipelineSeed } from "../engine/seed";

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

/** willy's default pipelines, in seeding order. */
export const PIPELINE_SEEDS: PipelineSeed[] = [manual, ...SOURCE_PIPELINES.map(sourcePipeline)];
