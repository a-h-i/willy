import { describe, expect, test } from "bun:test";
import { TENDER_SELECTION_DEFAULT } from "@willy/shared";
import { compileJsonSchema } from "@willy/shared/engine";
import { loadConfig } from "../src/config";
import { willyTools } from "../src/plugins";

const FILTERS = {
  maxTeamSize: 50,
  regionsInclude: [],
  regionsExclude: [],
  maxAgeDays: null,
  excludeStatuses: ["inactive", "acquired"],
};

/** The input each seeded source pipeline sends its tool. */
const SEEDED_INPUTS: Record<string, [string, unknown]> = {
  "YC directory": [
    "source.yc",
    {
      filters: {
        ...FILTERS,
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
  ],
  "Show HN": ["source.hn", { mode: "show_hn", filters: FILTERS }],
  "HN Who is hiring": ["source.hn", { mode: "who_is_hiring", filters: FILTERS }],
  EuropeanRemote: [
    "source.list",
    {
      url: "https://raw.githubusercontent.com/EuropeanRemote/european-remote-software-companies/main/README.md",
      format: "markdown",
      columns: { name: "Company", domain: "Company", country: "Headquarters", tags: "Tech stack" },
      extraColumns: ["Domain", "Work mode", "Hiring now"],
      resolver: "europeanremote",
      filters: FILTERS,
    },
  ],
  "EU GovTech catalogue": [
    "source.list",
    {
      url: "https://interoperable-europe.ec.europa.eu/sites/default/files/custom-page/attachment/2026-09/catalogue-of-eu-govtech-companies_dataset.csv",
      format: "csv",
      columns: { name: "Name", domain: "Website", status: "Status" },
      extraColumns: [
        "Status",
        "Size (staff)",
        "Founding Year",
        "Geographical Coverage - Country 1",
      ],
      filters: FILTERS,
    },
  ],
  "TED (RO, GR, IE)": [
    "source.ted",
    { ...TENDER_SELECTION_DEFAULT, countries: ["RO", "GR", "IE"] },
  ],
  "UK Find a Tender": ["source.uk_fts", TENDER_SELECTION_DEFAULT],
  "UK Contracts Finder": ["source.uk_cf", TENDER_SELECTION_DEFAULT],
};

describe("the seeded source pipelines' inputs", () => {
  test("each meets its tool's input schema", async () => {
    const tools = await willyTools({
      config: loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: "t" }),
    });
    for (const [name, [toolName, input]] of Object.entries(SEEDED_INPUTS)) {
      const tool = tools.find((t) => t.declaration.name === toolName);
      if (!tool) throw new Error(`${name}: no tool ${toolName}`);
      const compiled = compileJsonSchema(tool.declaration.inputSchema);
      if (!compiled.ok) throw new Error(`${name}: ${compiled.error}`);
      expect({ name, ok: compiled.schema.safeParse(input).success }).toEqual({ name, ok: true });
    }
  });
});
