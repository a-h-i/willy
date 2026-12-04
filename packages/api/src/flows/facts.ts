import {
  CORE_KINDS,
  countryCode,
  DEFAULT_LLM_OPTIONS,
  type ExtractDocument,
  type ExtractModel,
  FACTS_OUTPUT_SCHEMA,
  FACTS_TIERS,
  type FactKind,
  FactsNodeDataSchema,
  type FactsProviderName,
  type Finding,
  FindingSchema,
  factsPrompt,
  keywordText,
  MAX_KEYWORDS,
  modelCapability,
  type OrgData,
  type PageKind,
  RUN_DAYS,
  type SearchPurpose,
  type SearchTavilyResult,
  type Signal,
  type SiteMeta,
  satisfies,
  signalKey,
  truncate,
  type WikidataLookupResult,
} from "@willy/shared";
import { and, asc, eq, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";
import {
  companies,
  companyPages,
  flowResults,
  flowRuns,
  jobs,
  signals,
  workerSessions,
  workers,
} from "../db/schema";
import type { ApplyContext } from "../jobs/appliers";
import type { DbOrTx, Tx } from "../jobs/queue";
import { recordFactsFound } from "../metrics";
import { getLlmSettings } from "../settings/repo";
import { enqueueStep } from "./enqueue";
import { canonical, countMerge, type StoredSignal, stampLanded, updateProvenance } from "./merge";
import { loadResults } from "./results";
import { stampStep, writeSignals } from "./signals";

interface FactsCompany {
  id: string;
  domain: string;
  name: string;
}

type FactSignal = Extract<Signal, { type: FactKind }>;

const GEMINI_CAPABILITY = "llm:gemini";
const GEMINI_GRACE_MS = 86_400_000;
const RUN_MS = RUN_DAYS * 86_400_000;
const MAX_FINDINGS = 20;
const MAX_LEADERS = 5;
const MAX_QUERY_NAME = 200;
const MAX_QUERY = 400;
const SEARCH_RESULTS = 5;
const MAX_SEARCH_PAGES = 10;
const MAX_DOCUMENTS = 10;
const DOCUMENT_PAGE_CHARS = 3000;
const MAX_DOCUMENT_CHARS = 4500;
const DOCUMENT_KINDS = [
  "home",
  "about",
  "team",
  "careers",
  "sitemap",
] as const satisfies PageKind[];

type SearchHit = SearchTavilyResult["results"][number];

/** Starts a facts run when the company has none or its last one is over `RUN_DAYS` old; true when this call started it. */
export async function startFacts(tx: Tx, company: { id: string }, now: Date): Promise<boolean> {
  const started = await tx
    .insert(flowRuns)
    .values({ companyId: company.id, startedAt: now })
    .onConflictDoUpdate({
      target: flowRuns.companyId,
      set: { startedAt: sql`excluded.started_at` },
      setWhere: lt(flowRuns.startedAt, new Date(now.getTime() - RUN_MS)),
    })
    .returning({ companyId: flowRuns.companyId });
  return started.length > 0;
}

function yearOf(date: string): number | undefined {
  const match = /^\s*(\d{4})(?!\d)/.exec(date);
  return match ? Number(match[1]) : undefined;
}

/** The findings one organization of the site's JSON-LD states, with its page as the source. */
function siteFindings(org: OrgData): unknown[] {
  const base = { sources: [{ url: org.url }], jobId: null };
  const out: unknown[] = [];
  const staff = org.numberOfEmployees;
  const count = staff?.value ?? staff?.max ?? staff?.min;
  if (staff && count !== undefined) {
    const { min, max } = staff;
    out.push({ ...base, kind: "team_size", value: { count, min, max } });
  }
  const country = org.addressCountry && countryCode(org.addressCountry);
  if (country) {
    out.push({
      ...base,
      kind: "headquarters",
      value: { country, ...(org.addressLocality ? { city: org.addressLocality } : {}) },
    });
  }
  const year = org.foundingDate ? yearOf(org.foundingDate) : undefined;
  if (year !== undefined) out.push({ ...base, kind: "founded", value: { year } });
  for (const name of org.founders) {
    out.push({ ...base, kind: "leader", value: { name: name.trim(), role: "founder" } });
  }
  return out;
}

/** The accepted findings the site's organization data states, at most 20. */
export function acceptSite(orgData: OrgData[]): Finding[] {
  return orgData.flatMap(siteFindings).flatMap(accepted).slice(0, MAX_FINDINGS);
}

/** The texts as keywords, each once (case folded), at most 30. */
function keywordList(texts: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of texts) {
    const text = raw === undefined ? null : keywordText(raw);
    if (text === null || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push(text);
  }
  return out.slice(0, MAX_KEYWORDS);
}

/** The site's keywords: each organization's description, keywords, knowsAbout, naics and isicV4, then the home page's description, og:description and keywords. */
export function siteKeywords(orgData: OrgData[], meta: SiteMeta): string[] {
  return keywordList([
    ...orgData.flatMap((o) => [
      o.description,
      ...(o.keywords ?? []),
      ...(o.knowsAbout ?? []),
      o.naics,
      o.isicV4,
    ]),
    meta.description,
    meta.ogDescription,
    ...meta.keywords,
  ]);
}

/** A Wikidata item's industry labels as keywords. */
export function wikidataKeywords(result: WikidataLookupResult): string[] {
  return keywordList(result.item?.industries ?? []);
}

/** The web search for a company: its name without double quotes, cut to 200 chars, quoted, then its domain and what to look for. */
export function searchQuery(name: string, domain: string): string {
  const quoted = truncate(name.replaceAll('"', ""), MAX_QUERY_NAME);
  return truncate(`"${quoted}" ${domain} company employees headquarters founded`, MAX_QUERY);
}

/** The company's pages a model reads, at most 10 with refs `d1`…: its own `home`, `about`, `team` and `careers` pages then its sitemap pages, or its company search pages as snippet and text, each cut to 3 000 characters of page text. */
export async function documentsFor(
  db: DbOrTx,
  companyId: string,
  from: "site" | "search",
): Promise<ExtractDocument[]> {
  const head = sql<string>`left(${companyPages.text}, ${DOCUMENT_PAGE_CHARS})`;
  const rows =
    from === "site"
      ? await db
          .select({ url: companyPages.url, snippet: sql<null>`NULL`, text: head })
          .from(companyPages)
          .where(
            and(
              eq(companyPages.companyId, companyId),
              eq(companyPages.source, "site"),
              inArray(companyPages.kind, DOCUMENT_KINDS),
              sql`btrim(${companyPages.text}) <> ''`,
            ),
          )
          .orderBy(
            sql`array_position(ARRAY[${sql.join(
              DOCUMENT_KINDS.map((k) => sql`${k}`),
              sql`, `,
            )}]::text[], ${companyPages.kind})`,
            asc(companyPages.url),
          )
          .limit(MAX_DOCUMENTS)
      : await db
          .select({ url: companyPages.url, snippet: companyPages.snippet, text: head })
          .from(companyPages)
          .where(
            and(
              eq(companyPages.companyId, companyId),
              eq(companyPages.source, "search"),
              eq(companyPages.purpose, "company"),
            ),
          )
          .orderBy(sql`${companyPages.score} DESC NULLS LAST`, asc(companyPages.url))
          .limit(MAX_DOCUMENTS);
  return rows.map((r, i) => {
    const text = truncate(r.text, DOCUMENT_PAGE_CHARS);
    return {
      ref: `d${i + 1}`,
      url: r.url,
      text: truncate(r.snippet ? `${r.snippet}\n\n${text}` : text, MAX_DOCUMENT_CHARS),
    };
  });
}

/** Queues the steps a new run asks at `priority`; the `pages` step only while a core kind is missing after `site` and the site has a page to read. */
export async function queueFactsSteps(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
  ctx: ApplyContext,
  priority = 0,
): Promise<void> {
  await enqueueStep(tx, company, "wikidata", "wikidata_lookup", { domain: company.domain }, now, {
    priority,
  });
  await enqueueStep(
    tx,
    company,
    "search",
    "search_tavily",
    {
      query: searchQuery(company.name, company.domain),
      maxResults: SEARCH_RESULTS,
      excludeDomains: [company.domain],
    },
    now,
    { priority },
  );
  await queuePagesStep(tx, company, now, ctx, priority);
}

/** Queues the `pages` step of a run that started before the crawl landed, unless the run already has one. */
export async function queueLatePagesStep(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
  ctx: ApplyContext,
  priority = 0,
): Promise<void> {
  const [row] = await tx.execute<{ has: boolean }>(sql`SELECT EXISTS (
    SELECT 1 FROM ${jobs} JOIN ${flowRuns} ON ${flowRuns.companyId} = ${jobs.companyId}
    WHERE ${jobs.companyId} = ${company.id} AND ${jobs.flowNode} = 'pages'
      AND ${jobs.createdAt} >= ${flowRuns.startedAt}
  ) AS has`);
  if (row?.has !== false) return;
  await queuePagesStep(tx, company, now, ctx, priority);
}

/** Queues the `pages` step only while a core kind is missing and the site has a page to read. */
async function queuePagesStep(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
  ctx: ApplyContext,
  priority: number,
): Promise<void> {
  if ((await missingKinds(tx, company.id)).length === 0) return;
  const documents = await documentsFor(tx, company.id, "site");
  if (documents.length === 0) return;
  const { facts } = await getLlmSettings(tx);
  const capability = modelCapability(facts.provider, facts.model);
  if (capability === null) {
    ctx.logger.debug(
      { companyId: company.id, model: facts.model },
      "facts model is not a capability",
    );
    return;
  }
  const payload = extractPayload(company, facts, documents);
  await enqueueStep(tx, company, "pages", "llm_extract", payload, now, {
    requires: [capability],
    priority,
  });
}

/** The `llm_extract` payload that has the model read the documents for the company's facts. */
function extractPayload(
  company: { name: string; domain: string },
  model: { provider: ExtractModel["provider"]; model: string },
  documents: ExtractDocument[],
) {
  return {
    model: { provider: model.provider, model: model.model, options: { ...DEFAULT_LLM_OPTIONS } },
    prompt: factsPrompt(company),
    documents,
    schema: FACTS_OUTPUT_SCHEMA,
  };
}

/** True when a session of an unrevoked worker offering Gemini is live or ended within the last day. */
async function geminiOffered(tx: Tx, now: Date): Promise<boolean> {
  const since = new Date(now.getTime() - GEMINI_GRACE_MS);
  const sessions = await tx
    .select({ capabilities: workerSessions.capabilities })
    .from(workerSessions)
    .innerJoin(workers, eq(workers.id, workerSessions.workerId))
    .where(
      and(
        isNull(workers.revokedAt),
        sql`COALESCE(${workerSessions.endedAt}, ${workerSessions.expiresAt}) > ${since.toISOString()}::timestamptz`,
      ),
    );
  return sessions.some((s) => satisfies([GEMINI_CAPABILITY], s.capabilities));
}

/** Queues the readers of the company's search pages once they are stored: the local model, and the remote one when set and a worker offered Gemini within the last day; only while a core kind is missing and a company search page has something to read. */
export async function queueSearchReaders(
  tx: Tx,
  company: { id: string; domain: string; name: string },
  now: Date,
  ctx: ApplyContext,
  priority = 0,
): Promise<void> {
  if ((await missingKinds(tx, company.id)).length === 0) return;
  const documents = await documentsFor(tx, company.id, "search");
  if (documents.length === 0) return;
  const { facts, factsRemote } = await getLlmSettings(tx);
  const local = modelCapability(facts.provider, facts.model);
  if (local === null) {
    ctx.logger.debug(
      { domain: company.domain, model: facts.model },
      "facts model is not a capability",
    );
  } else {
    const payload = extractPayload(company, facts, documents);
    await enqueueStep(tx, company, "search-local", "llm_extract", payload, now, {
      requires: [local],
      priority,
    });
  }
  if (factsRemote && (await geminiOffered(tx, now))) {
    const payload = extractPayload(company, factsRemote, documents);
    await enqueueStep(tx, company, "search-gemini", "llm_extract", payload, now, {
      requires: [GEMINI_CAPABILITY],
      priority,
    });
  } else if (factsRemote) {
    ctx.logger.debug({ domain: company.domain }, "no worker offers gemini; search-gemini skipped");
  }
}

/** True when the URL is on the domain or one of its subdomains. */
function onSite(url: string, domain: string): boolean {
  const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  const site = domain.toLowerCase();
  return host === site || host.endsWith(`.${site}`);
}

/** A search result's publication date, when it reads as one. */
function publishedOf(value: string | undefined): Date | null {
  if (!value) return null;
  const at = new Date(value);
  const year = at.getUTCFullYear();
  return Number.isNaN(at.getTime()) || year < 1 || year > 9999 ? null : at;
}

/** Replaces the company's search pages of this purpose with the results off its own site, at most 10, locking the page rows it deletes or meets in URL order; a URL stored as a site page keeps the site row. Returns the number stored. */
export async function landSearch(
  tx: Tx,
  company: FactsCompany,
  purpose: SearchPurpose,
  results: SearchHit[],
  jobId: string,
  now: Date,
  ctx: ApplyContext,
): Promise<number> {
  const pages = results
    .filter((r) => !onSite(r.url, company.domain))
    .slice(0, MAX_SEARCH_PAGES)
    .map((r) => ({
      companyId: company.id,
      url: r.url,
      kind: "search" as const,
      source: "search" as const,
      purpose,
      title: r.title,
      snippet: r.snippet,
      text: r.text ?? "",
      score: r.score,
      publishedAt: publishedOf(r.publishedAt),
      fetchedAt: now,
    }))
    .sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  const ours = and(eq(companyPages.source, "search"), eq(companyPages.purpose, purpose));
  const met =
    pages.length === 0
      ? ours
      : or(
          ours,
          inArray(
            companyPages.url,
            pages.map((p) => p.url),
          ),
        );
  const locked = await tx
    .select({ url: companyPages.url, ours: sql<boolean>`${ours}` })
    .from(companyPages)
    .where(and(eq(companyPages.companyId, company.id), met))
    .orderBy(asc(companyPages.url))
    .for("update");
  const gone = locked.filter((p) => p.ours).map((p) => p.url);
  if (gone.length > 0) {
    await tx
      .delete(companyPages)
      .where(and(eq(companyPages.companyId, company.id), inArray(companyPages.url, gone)));
  }
  const stored =
    pages.length === 0
      ? []
      : await tx
          .insert(companyPages)
          .values(pages)
          .onConflictDoNothing({ target: [companyPages.companyId, companyPages.url] })
          .returning({ url: companyPages.url });
  if (purpose === "company") await stampStep(tx, company.id, "search", now);
  ctx.logger.debug(
    { domain: company.domain, purpose, pages: stored.length, jobId },
    "search landed",
  );
  return stored.length;
}

function accepted(candidate: unknown): Finding[] {
  const parsed = FindingSchema.safeParse(candidate);
  return parsed.success ? [parsed.data] : [];
}

/** The findings a Wikidata item states, with the item's page as the source. */
export function acceptWikidata(result: WikidataLookupResult): Finding[] {
  const { item } = result;
  if (!item) return [];
  const base = { sources: [{ url: `https://www.wikidata.org/wiki/${item.id}` }], jobId: null };
  const out: unknown[] = [];
  if (item.employees !== undefined) {
    const asOf = item.employeesAsOf ? { asOf: item.employeesAsOf } : {};
    out.push({ ...base, kind: "team_size", value: { count: item.employees, ...asOf } });
  }
  if (item.hqCountry)
    out.push({ ...base, kind: "headquarters", value: { country: item.hqCountry } });
  const year = item.inception ? yearOf(item.inception) : undefined;
  if (year !== undefined) out.push({ ...base, kind: "founded", value: { year } });
  for (const leader of item.leaders) {
    out.push({ ...base, kind: "leader", value: { name: leader.name.trim(), role: leader.role } });
  }
  return out.flatMap(accepted).slice(0, MAX_FINDINGS);
}

interface Chosen {
  tier: FactsProviderName;
  finding: Finding;
  landedAt: Date;
}

function toSignal({ tier, finding, landedAt }: Chosen): FactSignal {
  const urls = finding.sources.map((s) => s.url);
  const evidence = finding.sources.find((s) => s.quote)?.quote;
  return {
    type: finding.kind,
    step: "facts",
    url: urls[0] as string,
    observedAt: landedAt.toISOString(),
    strength: tier === "site" ? "strong" : "medium",
    ...(evidence ? { evidence } : {}),
    value: { ...finding.value, provider: tier, sources: urls },
  } as FactSignal;
}

/** Per core kind the first finding in tier order, from current rows else the rest; leaders as the union by name, current rows else the rest. */
function pickFindings(
  rows: { tier: FactsProviderName; findings: Finding[]; landedAt: Date; current: boolean }[],
) {
  const picks = new Map<FactKind, Chosen[]>();
  for (const current of [true, false]) {
    const pool = rows.filter((r) => r.current === current);
    for (const kind of CORE_KINDS) {
      if (picks.has(kind)) continue;
      for (const row of pool) {
        const finding = row.findings.find((f) => f.kind === kind);
        if (finding) {
          picks.set(kind, [{ tier: row.tier, finding, landedAt: row.landedAt }]);
          break;
        }
      }
    }
    if (!picks.has("leader")) {
      const leaders = new Map<string, Chosen>();
      for (const row of pool) {
        for (const finding of row.findings) {
          if (finding.kind !== "leader") continue;
          const key = signalKey({ type: "leader", value: finding.value, url: "" } as Signal);
          if (!leaders.has(key))
            leaders.set(key, { tier: row.tier, finding, landedAt: row.landedAt });
        }
      }
      if (leaders.size > 0) picks.set("leader", [...leaders.values()].slice(0, MAX_LEADERS));
    }
  }
  return picks;
}

function storedAsSignal(s: StoredSignal): FactSignal {
  return {
    type: s.type,
    step: "facts",
    url: s.url,
    observedAt: s.observedAt.toISOString(),
    strength: s.strength,
    ...(s.evidence === null ? {} : { evidence: s.evidence }),
    value: s.value,
  } as FactSignal;
}

/** A fact signal's type and value without its provenance. */
function identity(type: string, value: unknown): string {
  const { provider: _p, sources: _s, ...rest } = value as Record<string, unknown>;
  return canonical([type, rest]);
}

/** Re-merges the company's `facts` signals from its stored tier results, under the pass's company lock: a changed value replaces them, moves `last_enriched_at` and counts a merge; a changed source updates them in place; stamps `facts` at its newest tier landing. */
export async function mergeFacts(
  tx: Tx,
  company: FactsCompany,
  now: Date,
  ctx: ApplyContext,
): Promise<"changed" | "provenance" | "same"> {
  const landed = await loadResults(tx, company.id, FACTS_TIERS);
  if (landed.length === 0) return "same";
  const rows = landed.map((r) => {
    const parsed = FactsNodeDataSchema.safeParse(r.data);
    return {
      tier: r.node as FactsProviderName,
      findings: parsed.success ? parsed.data.findings : [],
      landedAt: r.landedAt,
      current: r.current,
    };
  });
  const stored = await tx
    .select()
    .from(signals)
    .where(and(eq(signals.companyId, company.id), eq(signals.step, "facts")));
  const picks = pickFindings(rows);
  const merged: FactSignal[] = [];
  const jobIds = new Map<string, string | null>();
  for (const kind of [...CORE_KINDS, "leader"] as const) {
    const picked = picks.get(kind);
    if (picked) {
      for (const pick of picked) {
        const signal = toSignal(pick);
        merged.push(signal);
        jobIds.set(signalKey(signal), pick.finding.jobId);
      }
      continue;
    }
    // A kind no stored result has keeps the signals it has.
    for (const s of stored.filter((s) => s.type === kind)) {
      merged.push(storedAsSignal(s));
      if (s.key) jobIds.set(s.key, s.jobId);
    }
  }

  const storedByKey = new Map(stored.map((s) => [s.key, s]));
  const changed =
    merged.length !== stored.length ||
    merged.some((m) => {
      const s = storedByKey.get(signalKey(m));
      return !s || identity(s.type, s.value) !== identity(m.type, m.value);
    });
  if (changed) {
    await writeSignals(tx, company.id, "facts", merged, null, jobIds);
    await stampLanded(tx, company.id, "facts", FACTS_TIERS);
    await countMerge(tx, company.id);
    await tx.update(companies).set({ lastEnrichedAt: now }).where(eq(companies.id, company.id));
    const found = merged.filter((m) => !storedByKey.has(signalKey(m)));
    ctx.afterCommit(() => {
      for (const f of found) recordFactsFound(f.type, f.value.provider);
    });
    ctx.logger.debug({ domain: company.domain, outcome: "changed" }, "facts merged");
    return "changed";
  }
  const outcome = (await updateProvenance(tx, merged, stored, jobIds)) ? "provenance" : "same";
  await stampLanded(tx, company.id, "facts", FACTS_TIERS);
  ctx.logger.debug({ domain: company.domain, outcome }, "facts merged");
  return outcome;
}

/** The kinds of the findings any tier landed in the company's current run, one row per finding. */
function foundKinds(companyId: SQL): SQL {
  const tiers = sql.join(
    FACTS_TIERS.map((t) => sql`${t}`),
    sql`, `,
  );
  return sql`
    SELECT finding->>'kind' AS kind
    FROM ${flowResults}
    JOIN ${flowRuns} ON ${flowRuns.companyId} = ${flowResults.companyId}
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(${flowResults.data}->'findings') = 'array'
        THEN ${flowResults.data}->'findings' ELSE '[]'::jsonb END
    ) AS finding
    WHERE ${flowResults.companyId} = ${companyId}
      AND ${flowResults.node} IN (${tiers})
      AND ${flowResults.landedAt} >= ${flowRuns.startedAt}`;
}

/** True when the company's current run has found every core kind. */
export function coreKindsFound(companyId: SQL): SQL {
  const core = sql.join(
    CORE_KINDS.map((k) => sql`${k}`),
    sql`, `,
  );
  return sql`((SELECT count(DISTINCT found.kind) FROM (${foundKinds(companyId)}) AS found
    WHERE found.kind IN (${core})) = ${CORE_KINDS.length}::int)`;
}

/** Core kinds no tier has found in the company's current run. */
export async function missingKinds(db: DbOrTx, companyId: string): Promise<FactKind[]> {
  const found = await db.execute<{ kind: string }>(
    sql`SELECT DISTINCT found.kind FROM (${foundKinds(sql`${companyId}::uuid`)}) AS found`,
  );
  const kinds = new Set(found.map((f) => f.kind));
  return CORE_KINDS.filter((k) => !kinds.has(k));
}
