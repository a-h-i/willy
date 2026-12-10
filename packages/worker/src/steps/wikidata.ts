import type { Cooldowns } from "@willy/harness";
import { QuotaExhausted } from "@willy/harness";
import { type Capability, type LeaderRole, truncate } from "@willy/shared";
import { politeFetch } from "../net/http";
import type { WikidataLookupResult } from "../plugins/step-schemas";

const ENDPOINT = "https://query.wikidata.org/sparql";
const QUOTA: Capability = "job:wikidata_lookup";
const TIMEOUT_MS = 30_000;
const MAX_LEADERS = 5;
const MAX_NAME = 120;
const MAX_INCEPTION = 40;
const MAX_INDUSTRIES = 10;
const MAX_INDUSTRY = 80;
const INDUSTRY_LANGS = ["en", "ro", "el", "ar"];
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;

type Item = NonNullable<WikidataLookupResult["item"]>;

interface Binding {
  item?: { value: string };
  p?: { value: string };
  value?: { value: string; "xml:lang"?: string };
  asOf?: { value: string };
}

/** The eight spellings of the domain's official website: scheme, `www.` and trailing slash. */
function siteIris(domain: string): string[] {
  return ["http", "https"].flatMap((scheme) =>
    ["", "www."].flatMap((www) =>
      ["", "/"].map((slash) => `<${scheme}://${www}${domain}${slash}>`),
    ),
  );
}

/** The organisation items whose official website (P856) is the domain, with employees (P1128 at P585), inception (P571), headquarters (P159) country (P17) code (P297), current CEOs (P169), human founders (P112) and industry (P452) labels in en, ro, el and ar. */
function queryFor(domain: string): string {
  return `SELECT DISTINCT ?item ?p ?value ?asOf WHERE {
  VALUES ?site { ${siteIris(domain).join(" ")} }
  ?item wdt:P856 ?site .
  FILTER EXISTS { ?item wdt:P31/wdt:P279* wd:Q43229 }
  OPTIONAL {
    { BIND("employees" AS ?p) ?item p:P1128 ?st . ?st ps:P1128 ?value . OPTIONAL { ?st pq:P585 ?asOf } }
    UNION { BIND("inception" AS ?p) ?item wdt:P571 ?value }
    UNION { BIND("country" AS ?p) ?item wdt:P159/wdt:P17/wdt:P297 ?value }
    UNION { BIND("ceo" AS ?p) ?item p:P169 ?ceo . ?ceo ps:P169 ?person . FILTER NOT EXISTS { ?ceo pq:P582 [] }
      ?person wdt:P31 wd:Q5 ; rdfs:label ?value . FILTER(LANG(?value) = "en") }
    UNION { BIND("founder" AS ?p) ?item wdt:P112 ?person .
      ?person wdt:P31 wd:Q5 ; rdfs:label ?value . FILTER(LANG(?value) = "en") }
    UNION { BIND("industry" AS ?p) ?item wdt:P452 ?industry .
      ?industry rdfs:label ?value . FILTER(LANG(?value) IN (${INDUSTRY_LANGS.map((l) => `"${l}"`).join(", ")})) }
  }
}
LIMIT 200`;
}

/** Seconds or an HTTP date in a Retry-After header, as the time to retry at. */
export function retryAfterOf(header: string | null): Date | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? undefined : new Date(at);
}

const qid = (iri: string) => /\/(Q\d+)$/.exec(iri)?.[1];

/** The item's industry labels, English first then ro, el and ar, each once case-folded, at most 10. */
function industriesOf(rows: Binding[]): string[] {
  const rank = (b: Binding) => INDUSTRY_LANGS.indexOf(b.value?.["xml:lang"] ?? "");
  const labels = rows
    .filter((b) => b.p?.value === "industry" && rank(b) >= 0)
    .sort((a, b) => rank(a) - rank(b))
    .map((b) =>
      truncate((b.value?.value ?? "").replace(/\s+/g, " ").trim(), MAX_INDUSTRY).trimEnd(),
    )
    .filter(Boolean);
  const seen = new Set<string>();
  return labels
    .filter((label) => {
      const key = label.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_INDUSTRIES);
}

/** The item with the lowest id among the bindings, mapped to the step's fields. */
function itemOf(bindings: Binding[]): Item | null {
  const ids = [...new Set(bindings.map((b) => qid(b.item?.value ?? "")).filter(Boolean))];
  const id = ids.sort((a, b) => Number(a?.slice(1)) - Number(b?.slice(1)))[0];
  if (!id) return null;
  const rows = bindings.filter((b) => qid(b.item?.value ?? "") === id);
  const values = (p: string) =>
    rows
      .filter((b) => b.p?.value === p && b.value)
      .map((b) => ({ value: b.value?.value ?? "", asOf: b.asOf?.value }));

  const item: Item = { id, leaders: [] };
  const counts = values("employees")
    .map((e) => ({ count: Math.round(Number(e.value)), asOf: e.asOf?.slice(0, 10) }))
    .filter((e) => Number.isSafeInteger(e.count) && e.count >= 0)
    .sort((a, b) => (b.asOf ?? "").localeCompare(a.asOf ?? ""));
  const latest = counts[0];
  if (latest) {
    item.employees = latest.count;
    if (latest.asOf && /^\d{4}-\d{2}-\d{2}$/.test(latest.asOf)) item.employeesAsOf = latest.asOf;
  }
  const inception = values("inception").find((v) => v.value.length <= MAX_INCEPTION);
  if (inception) item.inception = inception.value;
  const country = values("country").find((v) => /^[A-Z]{2}$/.test(v.value));
  if (country) item.hqCountry = country.value;

  const seen = new Set<string>();
  for (const role of ["ceo", "founder"] as const satisfies LeaderRole[]) {
    for (const { value } of values(role)) {
      const name = truncate(value.trim(), MAX_NAME);
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      item.leaders.push({ name, role });
    }
  }
  item.leaders = item.leaders.slice(0, MAX_LEADERS);
  const industries = industriesOf(rows);
  if (industries.length > 0) item.industries = industries;
  return item;
}

/** Looks the domain's organisation up on Wikidata by its official website. */
export async function wikidataLookup(
  domain: string,
  deps: { fetch?: typeof fetch; signal: AbortSignal; cooldowns: Cooldowns; spacingMs?: number },
): Promise<WikidataLookupResult> {
  const host = domain.trim().toLowerCase();
  if (!HOSTNAME.test(host)) throw new Error(`not a domain: ${domain.slice(0, 100)}`);
  const url = new URL(ENDPOINT);
  url.searchParams.set("query", queryFor(host));
  const res = await politeFetch(url.toString(), {
    signal: deps.signal,
    fetch: deps.fetch,
    spacingMs: deps.spacingMs,
    timeoutMs: TIMEOUT_MS,
    redirect: "error",
    headers: { Accept: "application/sparql-results+json" },
  });
  if (res.status === 429) {
    await res.body?.cancel();
    throw new QuotaExhausted(QUOTA, { retryAfter: retryAfterOf(res.headers.get("Retry-After")) });
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`wikidata answered ${res.status}`);
  }
  deps.cooldowns.succeeded(QUOTA);
  const body = (await res.json()) as {
    error?: { code?: string };
    results?: { bindings?: Binding[] };
  };
  if (body.error)
    throw new Error(`wikidata error: ${String(body.error.code ?? "unknown").slice(0, 200)}`);
  return { item: itemOf(body.results?.bindings ?? []) };
}
