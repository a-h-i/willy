import { DEFAULT_FILTERS, type Filters, type SourceConfig, type SourceKind } from "@willy/shared";
import type { Db } from "../db/client";
import { sources } from "../db/schema";

const SEED: { kind: SourceKind; name: string; config: SourceConfig; filters?: Filters }[] = [
  {
    kind: "yc",
    name: "YC directory",
    config: {},
    filters: { ...DEFAULT_FILTERS, maxAgeDays: 730 },
  },
  { kind: "hn", name: "Show HN", config: { mode: "show_hn" } },
  { kind: "hn", name: "HN Who is hiring", config: { mode: "who_is_hiring" } },
  {
    kind: "list",
    name: "EuropeanRemote",
    config: {
      url: "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
      format: "markdown",
      columns: { name: "Company", domain: "Domain", country: "Headquarters", tags: "Tech stack" },
      extraColumns: ["Work mode", "Hiring now"],
    },
  },
];

/** Inserts the default sources that are missing by name, disabled, leaving existing ones untouched. */
export async function seedSources(db: Db): Promise<void> {
  await db
    .insert(sources)
    .values(SEED.map((s) => ({ ...s, filters: s.filters ?? DEFAULT_FILTERS, enabled: false })))
    .onConflictDoNothing({ target: sources.name });
}
