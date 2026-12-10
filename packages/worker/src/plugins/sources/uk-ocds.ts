import { abortableWait } from "@willy/harness";
import { matchNotice, type SourceConfig, type TenderRecord } from "@willy/shared";
import { z } from "zod";
import type { SourceRunOutput } from "../step-schemas";
import { fetchOk, type SourceCtx } from "./common";
import { groupParties, type TenderParty } from "./tenders";

const FTS_URL = "https://www.find-tender.service.gov.uk/api/1.0/ocdsReleasePackages";
const CF_URL = "https://www.contractsfinder.service.gov.uk/Published/Notices/OCDS/Search";
const FTS_NOTICE_URL = "https://www.find-tender.service.gov.uk/Notice/";
const CF_NOTICE_URL = "https://www.contractsfinder.service.gov.uk/Notice/";

const MAX_PAGES = 300;
const DEFAULT_WINDOW_MS = 7 * 86_400_000;
const MAX_RETRY_AFTER_S = 120;
const CF_BLOCK_WAIT_MS = 300_000;
const UNAVAILABLE_WAIT_MS = 30_000;

const classification = z.object({ scheme: z.string().optional(), id: z.string().optional() });
const item = z.object({
  classification: classification.nullish(),
  additionalClassifications: z.array(classification).nullish(),
});
const money = z.object({ amount: z.number().nullish(), currency: z.string().nullish() });
const documents = z.array(z.object({ url: z.string().nullish() })).nullish();

const ReleaseSchema = z.object({
  id: z.string(),
  date: z.string(),
  tag: z.array(z.string()).default([]),
  parties: z
    .array(
      z.object({
        id: z.string().nullish(),
        name: z.string().nullish(),
        roles: z.array(z.string()).default([]),
        details: z.object({ url: z.string().nullish() }).nullish(),
        contactPoint: z.object({ url: z.string().nullish() }).nullish(),
        address: z.object({ country: z.string().nullish() }).nullish(),
      }),
    )
    .default([]),
  tender: z
    .object({
      title: z.string().nullish(),
      description: z.string().nullish(),
      classification: classification.nullish(),
      items: z.array(item).nullish(),
      value: money.nullish(),
      tenderPeriod: z.object({ endDate: z.string().nullish() }).nullish(),
      documents,
    })
    .nullish(),
  awards: z
    .array(
      z.object({
        value: money.nullish(),
        suppliers: z.array(z.object({ id: z.string().nullish() })).nullish(),
        items: z.array(item).nullish(),
        documents,
      }),
    )
    .nullish(),
});
type Release = z.infer<typeof ReleaseSchema>;
type Party = Release["parties"][number];

const PackageSchema = z.object({
  releases: z.array(z.unknown()),
  links: z.object({ next: z.string().nullish() }).nullish(),
});

const isoOf = (value: string | null | undefined): string | undefined => {
  const at = value ? new Date(value) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : undefined;
};

/** Every CPV code a release carries: the tender's, and each item's, in the tender and in its awards. */
function cpvOf(release: Release): string[] {
  const items = [
    ...(release.tender?.items ?? []),
    ...(release.awards ?? []).flatMap((a) => a.items ?? []),
  ];
  const all = [
    release.tender?.classification,
    ...items.flatMap((i) => [i.classification, ...(i.additionalClassifications ?? [])]),
  ];
  const codes = all.flatMap((c) =>
    c?.scheme?.toUpperCase() === "CPV" && /^\d{8}$/.test(c.id ?? "") ? [c.id as string] : [],
  );
  return [...new Set(codes)];
}

/** The party's website: `details.url`, then `contactPoint.url`; no other contact point field is read. */
const websiteOf = (party: Party): string | null =>
  party.details?.url?.trim() || party.contactPoint?.url?.trim() || null;

const countryOf = (party: Party): string => {
  const code = party.address?.country?.toUpperCase();
  return code && /^[A-Z]{2}$/.test(code) ? code : "GB";
};

type Origin = {
  source: "uk_fts" | "uk_cf";
  noticeUrl: (release: Release) => string;
};

const FTS_ORIGIN: Origin = {
  source: "uk_fts",
  noticeUrl: (release) => `${FTS_NOTICE_URL}${encodeURIComponent(release.id)}`,
};

const CF_ORIGIN: Origin = {
  source: "uk_cf",
  noticeUrl(release) {
    const urls = [
      ...(release.tender?.documents ?? []),
      ...(release.awards ?? []).flatMap((a) => a.documents ?? []),
    ].flatMap((d) => (d.url?.startsWith(CF_NOTICE_URL) ? [d.url] : []));
    return urls[0] ?? `${CF_NOTICE_URL}${encodeURIComponent(release.id.replace(/-\d+$/, ""))}`;
  },
};

/** The parties of a release that passes the selection, or null when it does not. */
function readRelease(
  release: Release,
  config: SourceConfig<"uk_fts">,
  origin: Origin,
): TenderParty[] | null {
  const noticeType = release.tag.includes("award")
    ? "award"
    : release.tag.includes("tender")
      ? "tender"
      : null;
  const publishedAt = isoOf(release.date);
  if (!noticeType || !publishedAt) return null;
  const cpv = cpvOf(release);
  const title = (release.tender?.title ?? "").trim().slice(0, 500);
  const text = `${title} ${release.tender?.description ?? ""}`;
  const matchedBy = matchNotice({ cpv, text }, config);
  if (!matchedBy) return null;
  const buyers = release.parties.filter((p) => p.roles.includes("buyer") && p.name?.trim());
  const awardIds = new Set(
    (release.awards ?? []).flatMap((a) => a.suppliers ?? []).map((s) => s.id),
  );
  const winners =
    noticeType === "award"
      ? release.parties.filter(
          (p) => p.roles.includes("supplier") && p.name?.trim() && awardIds.has(p.id),
        )
      : [];
  const value =
    release.tender?.value?.amount != null ? release.tender.value : release.awards?.[0]?.value;
  const deadline = isoOf(release.tender?.tenderPeriod?.endDate);
  const record: Omit<TenderRecord, "role"> = {
    source: origin.source,
    noticeId: release.id.slice(0, 100),
    title,
    buyer: [...new Set(buyers.map((b) => (b.name ?? "").trim()))].join("; ").slice(0, 300),
    url: origin.noticeUrl(release),
    publishedAt,
    ...(value?.amount != null && value.amount >= 0 ? { valueAmount: value.amount } : {}),
    ...(value?.currency?.length === 3 ? { currency: value.currency } : {}),
    ...(deadline ? { deadline } : {}),
    cpv: cpv.slice(0, 10),
    matchedBy,
    noticeType,
  };
  const ofRole = (role: TenderRecord["role"], parties: Party[]): TenderParty[] =>
    config.roles.includes(role)
      ? parties.map((p) => ({
          name: (p.name ?? "").trim(),
          website: websiteOf(p),
          country: countryOf(p),
          record: { ...record, role },
        }))
      : [];
  return [...ofRole("buyer", buyers), ...ofRole("winner", winners)];
}

/** A source refused a request with this status, asking to retry at `retryAfter` when it said so. */
export class SourceRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter?: Date,
  ) {
    super(message);
    this.name = "SourceRefused";
  }
}

/** The time a Retry-After header (seconds or an HTTP date) names, or undefined. */
function retryAt(res: Response): Date | undefined {
  const header = res.headers.get("retry-after");
  if (header === null || header.trim() === "") return undefined;
  const seconds = Number(header);
  const at = Number.isFinite(seconds) ? new Date(Date.now() + seconds * 1000) : new Date(header);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

/** How long to wait after a refused request, or null when the request must not be retried. */
type Backoff = (res: Response) => number | null;

/** Find a Tender's 429 and 503: wait Retry-After seconds when it is at most 120. */
const ftsBackoff: Backoff = (res) => {
  const header = res.headers.get("retry-after");
  if (res.status === 503 && header === null) return UNAVAILABLE_WAIT_MS;
  const seconds = Number(header);
  return Number.isFinite(seconds) && seconds >= 0 && seconds <= MAX_RETRY_AFTER_S
    ? seconds * 1000
    : null;
};

/** Contracts Finder's 403: wait five minutes. */
const cfBackoff: Backoff = () => CF_BLOCK_WAIT_MS;

/** One page; a refused request (the status in `refused`) is retried once after its backoff. */
async function getPage(
  url: string,
  ctx: SourceCtx,
  refused: number[],
  backoff: Backoff,
): Promise<z.infer<typeof PackageSchema>> {
  const get = () => fetchOk(url, ctx, { accept: refused, headers: { Accept: "application/json" } });
  let res = await get();
  if (refused.includes(res.status)) {
    const wait = backoff(res);
    const refusedAt = retryAt(res);
    await res.body?.cancel().catch(() => {});
    if (wait === null) {
      throw new SourceRefused(`GET ${url} failed with HTTP ${res.status}`, res.status, refusedAt);
    }
    ctx.log(`uk source answered ${res.status}; waiting ${wait / 1000} s`);
    await abortableWait(wait, ctx.signal);
    res = await get();
    if (refused.includes(res.status)) {
      const again = retryAt(res);
      await res.body?.cancel().catch(() => {});
      throw new SourceRefused(`GET ${url} failed with HTTP ${res.status} twice`, res.status, again);
    }
  }
  return PackageSchema.parse(await res.json());
}

interface Feed {
  first: string;
  refused: number[];
  backoff: Backoff;
  origin: Origin;
}

async function discover(
  feed: Feed,
  config: SourceConfig<"uk_fts">,
  ctx: SourceCtx,
): Promise<SourceRunOutput> {
  const label = feed.origin.source;
  const host = new URL(feed.first).host;
  const seen = new Set<string>();
  const parties: TenderParty[] = [];
  let filtered = 0;
  let cursor: string | undefined;
  let url: string | undefined = feed.first;
  for (let n = 0; url; n++) {
    if (n >= MAX_PAGES) throw new Error(`${label} returned more than ${MAX_PAGES} pages`);
    const body = await getPage(url, ctx, feed.refused, feed.backoff);
    const valid = body.releases.flatMap((raw) => {
      const parsed = ReleaseSchema.safeParse(raw);
      return parsed.success ? [parsed.data] : [];
    });
    if (body.releases.length > 0 && valid.length === 0) {
      throw new Error(
        `${label} page ${n + 1} has ${body.releases.length} releases, none in the expected shape`,
      );
    }
    filtered += body.releases.length - valid.length;
    for (const release of valid) {
      if (seen.has(release.id)) continue;
      seen.add(release.id);
      const at = isoOf(release.date);
      if (at && (!cursor || at > cursor)) cursor = at;
      const read = readRelease(release, config, feed.origin);
      if (!read) {
        filtered++;
        ctx.log(`${label} release ${release.id} filtered`);
        continue;
      }
      parties.push(...read);
    }
    const next = body.links?.next;
    url = next ? new URL(next, url).href : undefined;
    if (url && new URL(url).host !== host)
      throw new Error(`${label} next page is on ${new URL(url).host}`);
    if (body.releases.length === 0) url = undefined;
  }
  const { candidates, skipped } = groupParties(parties, ctx.log);
  ctx.log(
    `${label} run: ${seen.size} releases, ${filtered} filtered, ${candidates.length} candidates, ${skipped.no_domain} without a domain, ${skipped.shared_host} on a shared host`,
  );
  return { candidates, skipped: { filtered, ...skipped }, ...(cursor ? { cursor } : {}) };
}

const sinceParam = (since: string | undefined): string =>
  (since ? new Date(since) : new Date(Date.now() - DEFAULT_WINDOW_MS)).toISOString().slice(0, 19);

/** Buyers and suppliers of Find a Tender releases updated since `since`, one candidate per registrable domain. */
export function discoverUkFts(
  config: SourceConfig<"uk_fts">,
  since: string | undefined,
  ctx: SourceCtx,
): Promise<SourceRunOutput> {
  const first = `${FTS_URL}?updatedFrom=${sinceParam(since)}&stages=tender,award&limit=100`;
  return discover(
    { first, refused: [429, 503], backoff: ftsBackoff, origin: FTS_ORIGIN },
    config,
    ctx,
  );
}

/** Buyers and suppliers of Contracts Finder releases published since `since`, one candidate per registrable domain. */
export function discoverUkCf(
  config: SourceConfig<"uk_cf">,
  since: string | undefined,
  ctx: SourceCtx,
): Promise<SourceRunOutput> {
  const first = `${CF_URL}?publishedFrom=${sinceParam(since)}&stages=tender,award&limit=100`;
  return discover({ first, refused: [403], backoff: cfBackoff, origin: CF_ORIGIN }, config, ctx);
}
