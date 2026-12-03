import {
  DEFAULT_FILTERS,
  type Filters,
  type SourceConfig,
  type SourceKind,
  TENDER_SELECTION_DEFAULT,
} from "@willy/shared";
import type { Db } from "../db/client";
import { sources } from "../db/schema";
import { touch } from "../live/touch";

const SEED: {
  kind: SourceKind;
  name: string;
  config: SourceConfig;
  filters?: Filters;
  intervalMinutes?: number;
  maxNewPerRun?: number;
}[] = [
  {
    kind: "yc",
    name: "YC directory",
    config: {},
    filters: {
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
    },
  },
  { kind: "hn", name: "Show HN", config: { mode: "show_hn" } },
  { kind: "hn", name: "HN Who is hiring", config: { mode: "who_is_hiring" } },
  {
    kind: "list",
    name: "EuropeanRemote",
    config: {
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
    },
    intervalMinutes: 10080,
  },
  {
    kind: "list",
    name: "EU GovTech catalogue",
    config: {
      url: "https://interoperable-europe.ec.europa.eu/sites/default/files/custom-page/attachment/2026-09/catalogue-of-eu-govtech-companies_dataset.csv",
      format: "csv",
      columns: { name: "Name", domain: "Website", status: "Status" },
      extraColumns: [
        "Status",
        "Size (staff)",
        "Founding Year",
        "Geographical Coverage - Country 1",
      ],
    },
  },
  {
    kind: "ted",
    name: "TED (RO, GR, IE)",
    config: { ...TENDER_SELECTION_DEFAULT, countries: ["RO", "GR", "IE"] },
    maxNewPerRun: 200,
  },
  {
    kind: "uk_fts",
    name: "UK Find a Tender",
    config: TENDER_SELECTION_DEFAULT,
    maxNewPerRun: 200,
  },
  {
    kind: "uk_cf",
    name: "UK Contracts Finder",
    config: TENDER_SELECTION_DEFAULT,
    maxNewPerRun: 200,
  },
];

/** Inserts the default sources that are missing by name, disabled, leaving existing ones untouched. */
export async function seedSources(db: Db): Promise<void> {
  const inserted = await db
    .insert(sources)
    .values(SEED.map((s) => ({ ...s, filters: s.filters ?? DEFAULT_FILTERS, enabled: false })))
    .onConflictDoNothing({ target: sources.name })
    .returning({ id: sources.id });
  if (inserted.length > 0) touch(db, { kind: "sources" });
}
