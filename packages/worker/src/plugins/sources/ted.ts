import {
  alpha2OfAlpha3,
  alpha3OfAlpha2,
  IT_ADJACENT_DIVISIONS,
  matchNotice,
  type SourceConfig,
  type TenderRecord,
} from "@willy/shared";
import { z } from "zod";
import type { SourceRunOutput } from "../step-schemas";
import { fetchOk, type SourceCtx } from "./common";
import { groupParties, type TenderParty } from "./tenders";

export const TED_SEARCH_URL = "https://api.ted.europa.eu/v3/notices/search";

const PAGE_SIZE = 250;
const MAX_PAGES = 60;
const DEFAULT_WINDOW_MS = 30 * 86_400_000;

/** The notice fields willy reads; contact points are never asked for. */
const FIELDS = [
  "publication-number",
  "form-type",
  "publication-date",
  "title-proc",
  "buyer-name",
  "buyer-internet-address",
  "buyer-country",
  "winner-name",
  "winner-internet-address",
  "winner-country",
  "estimated-value-proc",
  "estimated-value-cur-proc",
  "classification-cpv",
  "main-activity",
  "deadline-receipt-tender-date-lot",
  "deadline-receipt-tender-time-lot",
];

const NOTICE_TYPES: Record<string, TenderRecord["noticeType"]> = {
  competition: "tender",
  result: "award",
};

const strings = z.array(z.string()).optional();
const names = z.record(z.string(), z.array(z.string())).optional();

const NoticeSchema = z.object({
  "publication-number": z.string(),
  "form-type": z.string().optional(),
  "publication-date": z.string(),
  "title-proc": z.record(z.string(), z.string()).optional(),
  "buyer-name": names,
  "buyer-internet-address": strings,
  "buyer-country": strings,
  "winner-name": names,
  "winner-internet-address": strings,
  "winner-country": strings,
  "estimated-value-proc": z.union([z.string(), z.number()]).optional(),
  "estimated-value-cur-proc": z.string().optional(),
  "classification-cpv": strings,
  "main-activity": strings,
  "deadline-receipt-tender-date-lot": strings,
  "deadline-receipt-tender-time-lot": strings,
});
export type Notice = z.infer<typeof NoticeSchema>;

const SearchSchema = z.object({ notices: z.array(z.unknown()) });

const OFFSET = "(Z|[+-]\\d{2}:\\d{2})?";
const DATE_RE = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})${OFFSET}$`);
const TIME_RE = new RegExp(`^(\\d{2}:\\d{2}(?::\\d{2})?)${OFFSET}$`);

/** A TED date with an offset (`2026-11-26+01:00`) as the datetime of that midnight, joined with a time when given. */
function tedDateTime(date: string, time?: string): string | undefined {
  const d = DATE_RE.exec(date.trim());
  if (!d) return undefined;
  const t = time ? TIME_RE.exec(time.trim()) : null;
  const at = new Date(`${d[1]}T${t?.[1] ?? "00:00:00"}${t?.[2] ?? d[2] ?? "Z"}`);
  return Number.isNaN(at.getTime()) ? undefined : at.toISOString();
}

/** The earliest lot deadline, each lot's date joined with its time. */
function deadlineOf(notice: Notice): string | undefined {
  const dates = notice["deadline-receipt-tender-date-lot"] ?? [];
  const times = notice["deadline-receipt-tender-time-lot"] ?? [];
  const all = dates.flatMap((date, i) => tedDateTime(date, times[i]) ?? []);
  return all.sort()[0];
}

/** The distinct names of the first language a multilingual name field gives. */
function namesOf(field: Notice["buyer-name"]): string[] {
  const first = Object.values(field ?? {})[0] ?? [];
  return [...new Set(first.map((n) => n.trim()).filter(Boolean))];
}

const distinct = (values: string[] | undefined) => [
  ...new Set((values ?? []).map((v) => v.trim()).filter(Boolean)),
];

/** The parties of one role; a name pairs with a website and country only when the notice names one party and at most one website. */
export function partiesOf(
  notice: Notice,
  role: TenderRecord["role"],
  record: Omit<TenderRecord, "role">,
): TenderParty[] {
  const partyNames = namesOf(notice[`${role}-name`]);
  const websites = distinct(notice[`${role}-internet-address`]);
  const countries = notice[`${role}-country`] ?? [];
  const paired = partyNames.length === 1 && websites.length <= 1;
  return partyNames.map((name) => ({
    name,
    website: paired ? (websites[0] ?? null) : null,
    country: paired ? alpha2OfAlpha3(countries[0] ?? "") : undefined,
    record: { ...record, role },
  }));
}

/** The parties of a notice that passes the selection, or null when it does not. */
function readNotice(
  notice: Notice,
  config: SourceConfig<"ted">,
): { parties: TenderParty[]; publishedAt?: string } | null {
  const publishedAt = tedDateTime(notice["publication-date"]);
  const noticeType = NOTICE_TYPES[notice["form-type"] ?? ""];
  if (!noticeType || !publishedAt) return null;
  const allCpv = distinct(notice["classification-cpv"]).filter((c) => /^\d{8}$/.test(c));
  const title = (Object.values(notice["title-proc"] ?? {})[0] ?? "").trim().slice(0, 500);
  const matchedBy = matchNotice({ cpv: allCpv, text: title }, config);
  if (!matchedBy) return null;
  const id = notice["publication-number"];
  const amount = Number(notice["estimated-value-proc"]);
  const currency = notice["estimated-value-cur-proc"];
  const activity = notice["main-activity"]?.[0];
  const deadline = deadlineOf(notice);
  const record: Omit<TenderRecord, "role"> = {
    source: "ted",
    noticeId: id,
    title,
    buyer: namesOf(notice["buyer-name"]).join("; ").slice(0, 300),
    url: `https://ted.europa.eu/en/notice/-/detail/${encodeURIComponent(id)}`,
    publishedAt,
    ...(notice["estimated-value-proc"] !== undefined && Number.isFinite(amount) && amount >= 0
      ? { valueAmount: amount }
      : {}),
    ...(currency?.length === 3 ? { currency } : {}),
    ...(deadline ? { deadline } : {}),
    cpv: allCpv.slice(0, 10),
    ...(activity ? { activity: activity.slice(0, 40) } : {}),
    matchedBy,
    noticeType,
  };
  const parties = config.roles.flatMap((role) => partiesOf(notice, role, record));
  return { parties, publishedAt };
}

/** The search query for one buyer country: the selected CPV codes, plus the IT-adjacent divisions when keywords may match. */
function queryOf(config: SourceConfig<"ted">, alpha3: string, since: Date): string | null {
  const hasKeywords = Object.values(config.keywords).some((list) => (list ?? []).length > 0);
  const divisions = hasKeywords ? IT_ADJACENT_DIVISIONS.map((d) => `${d}000000`) : [];
  const codes = [...new Set([...config.cpv, ...divisions])];
  if (codes.length === 0) return null;
  const day = since.toISOString().slice(0, 10).replaceAll("-", "");
  return `buyer-country IN (${alpha3}) AND publication-date >= ${day} AND classification-cpv IN (${codes.join(" ")})`;
}

/** Every notice the query finds, with the count of notices not in the expected shape; a page of only such notices fails the run. */
async function searchAll(
  query: string,
  ctx: SourceCtx,
): Promise<{ notices: Notice[]; invalid: number }> {
  const out: Notice[] = [];
  let invalid = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = JSON.stringify({
      query,
      fields: FIELDS,
      limit: PAGE_SIZE,
      page,
      scope: "ALL",
      paginationMode: "PAGE_NUMBER",
    });
    const res = await fetchOk(TED_SEARCH_URL, ctx, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/json", Accept: "application/json" },
    });
    const { notices } = SearchSchema.parse(await res.json());
    const valid = notices.flatMap((n) => {
      const parsed = NoticeSchema.safeParse(n);
      return parsed.success ? [parsed.data] : [];
    });
    if (notices.length > 0 && valid.length === 0) {
      throw new Error(`TED page ${page} has ${notices.length} notices, none in the expected shape`);
    }
    invalid += notices.length - valid.length;
    out.push(...valid);
    if (notices.length < PAGE_SIZE) return { notices: out, invalid };
  }
  throw new Error(`TED search returned more than ${MAX_PAGES} pages: ${query}`);
}

/** Buyers and winners of TED notices for the configured countries published since `since`, one candidate per registrable domain. */
export async function discoverTed(
  config: SourceConfig<"ted">,
  since: string | undefined,
  ctx: SourceCtx,
): Promise<SourceRunOutput> {
  const from = since ? new Date(since) : new Date(Date.now() - DEFAULT_WINDOW_MS);
  const seen = new Set<string>();
  const parties: TenderParty[] = [];
  let filtered = 0;
  let cursor: string | undefined;
  for (const country of config.countries) {
    const alpha3 = alpha3OfAlpha2(country);
    const query = alpha3 ? queryOf(config, alpha3, from) : null;
    if (!query) continue;
    const found = await searchAll(query, ctx);
    filtered += found.invalid;
    for (const notice of found.notices) {
      const id = notice["publication-number"];
      if (seen.has(id)) continue;
      seen.add(id);
      const read = readNotice(notice, config);
      const published = read?.publishedAt ?? tedDateTime(notice["publication-date"]);
      if (published && (!cursor || published > cursor)) cursor = published;
      if (!read) {
        filtered++;
        ctx.log(`ted notice ${id} filtered`);
        continue;
      }
      parties.push(...read.parties);
    }
  }
  const { candidates, skipped } = groupParties(parties, ctx.log);
  ctx.log(
    `ted run: ${seen.size} notices, ${filtered} filtered, ${candidates.length} candidates, ${skipped.no_domain} without a domain, ${skipped.shared_host} on a shared host`,
  );
  return { candidates, skipped: { filtered, ...skipped }, ...(cursor ? { cursor } : {}) };
}
