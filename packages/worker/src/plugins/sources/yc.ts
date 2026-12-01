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
    if (r.batch) facts.batch = r.batch;
    if (r.isHiring != null) facts.isHiring = r.isHiring;
    if (r.status) facts.status = r.status.toLowerCase();
    if (r.tags) facts.tags = r.tags;
    out.push(candidate(r.name, website, sourceUrl, facts));
  }
  return out;
}
