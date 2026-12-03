// Read-only export of 40 trial companies with their site pages and stored site data.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import { OrgDataSchema } from "../../packages/shared/src/index";
import type { FactsCase } from "../../packages/worker/src/bakeoff/facts";
import { parse } from "./args";

const COMPANIES = 40;
const { out } = parse([], []);
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");

const sql = new SQL({ url, max: 1 });

const cases: FactsCase[] = await sql.begin("read only", async (tx) => {
  const companies: { id: string; domain: string; name: string; site_data: unknown }[] = await tx`
    SELECT id, domain, name, site_data FROM companies ORDER BY domain LIMIT ${COMPANIES}`;
  const out: FactsCase[] = [];
  for (const c of companies) {
    const pages: { url: string; text: string }[] = await tx`
      SELECT url, left(text, 3000) AS text FROM company_pages
      WHERE company_id = ${c.id} AND source = 'site'
        AND kind IN ('home', 'about', 'team', 'careers', 'sitemap')
        AND btrim(text) <> ''
      ORDER BY array_position(ARRAY['home', 'about', 'team', 'careers', 'sitemap']::text[], kind), url
      LIMIT 10`;
    const data = c.site_data as { orgData?: unknown } | null;
    out.push({
      domain: c.domain,
      name: c.name,
      siteDocuments: pages.map((p, i) => ({ ref: `d${i + 1}`, url: p.url, text: p.text })),
      orgData: OrgDataSchema.array()
        .catch([])
        .parse(data?.orgData ?? []),
      searchDocuments: [],
      hasSiteData: data !== null,
    });
  }
  return out;
});
await sql.close();

await Bun.write(join(out, "facts-companies.json"), JSON.stringify(cases, null, 2));
const answers = join(out, "facts-answers.json");
if (!existsSync(answers)) await Bun.write(answers, "[]\n");
console.log(
  `exported ${cases.length} companies to ${join(out, "facts-companies.json")}; ${cases.filter((c) => c.hasSiteData).length} have site data`,
);
