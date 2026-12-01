import type { Candidate, CandidateFacts, SourceConfig } from "@willy/shared";
import { z } from "zod";
import { candidate, fetchOk, normaliseUrl, type SourceCtx } from "./common";

const YC_URL = "https://yc-oss.github.io/api/companies/all.json";

const YcRecord = z.looseObject({
  name: z.string(),
  slug: z.string().nullish(),
  website: z.string().nullish(),
  batch: z.string().nullish(),
  team_size: z.number().nullish(),
  regions: z.array(z.string()).nullish(),
  isHiring: z.boolean().nullish(),
  status: z.string().nullish(),
  tags: z.array(z.string()).nullish(),
  url: z.string().nullish(),
});

const SEASON_MONTH: Record<string, number> = {
  winter: 0,
  w: 0,
  spring: 3,
  x: 3,
  summer: 5,
  s: 5,
  fall: 8,
  f: 8,
};

/** The first day of a YC batch's season ("Winter 2024", "W24", "X25"), or undefined for another format. */
export function batchStart(batch: string): string | undefined {
  const m =
    /^\s*(winter|spring|summer|fall)\s+(\d{4})\s*$/i.exec(batch) ??
    /^\s*([wxsf])(\d{2})\s*$/i.exec(batch);
  const month = m?.[1] ? SEASON_MONTH[m[1].toLowerCase()] : undefined;
  if (!m?.[2] || month === undefined) return undefined;
  const year = m[2].length === 2 ? 2000 + Number(m[2]) : Number(m[2]);
  return new Date(Date.UTC(year, month, 1)).toISOString();
}

export async function discoverYc(
  _config: SourceConfig<"yc">,
  ctx: SourceCtx,
): Promise<Candidate[]> {
  const records = z.array(YcRecord).parse(await (await fetchOk(YC_URL, ctx)).json());
  const out: Candidate[] = [];
  for (const r of records) {
    const website = r.website ? normaliseUrl(r.website) : null;
    if (!website) continue;
    const sourceUrl = r.url || (r.slug ? `https://www.ycombinator.com/companies/${r.slug}` : null);
    if (!sourceUrl) continue;
    const facts: CandidateFacts = {};
    if (r.team_size != null) facts.teamSize = Math.trunc(r.team_size);
    if (r.regions) facts.regions = r.regions;
    if (r.batch) {
      facts.batch = r.batch;
      const postedAt = batchStart(r.batch);
      if (postedAt) facts.postedAt = postedAt;
    }
    if (r.isHiring != null) facts.isHiring = r.isHiring;
    if (r.status) facts.status = r.status.toLowerCase();
    if (r.tags) facts.tags = r.tags;
    out.push(candidate(r.name, website, sourceUrl, facts));
  }
  return out;
}
