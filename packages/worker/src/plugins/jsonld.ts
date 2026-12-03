import { type OrgData, truncate } from "@willy/shared";

const MAX_ORGS = 10;
const MAX_FOUNDERS = 5;
const SCRIPT =
  /<script\b[^>]*\btype\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script\s*>/gi;

/** schema.org Organization and its subtypes. */
const ORG_TYPES = new Set([
  "organization",
  "corporation",
  "localbusiness",
  "onlinebusiness",
  "onlinestore",
  "professionalservice",
  "ngo",
  "educationalorganization",
  "governmentorganization",
  "medicalorganization",
  "newsmediaorganization",
  "researchorganization",
  "sportsorganization",
  "performinggroup",
  "airline",
  "consortium",
  "fundingscheme",
  "librarysystem",
  "workersunion",
]);

type Node = Record<string, unknown>;

const isNode = (v: unknown): v is Node => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

function isOrg(node: Node): boolean {
  return list(node["@type"]).some(
    (t) => typeof t === "string" && ORG_TYPES.has(t.replace(/^.*[/:]/, "").toLowerCase()),
  );
}

/** Top-level nodes of a JSON-LD document, `@graph` members included. */
function nodesOf(doc: unknown): Node[] {
  return list(doc).flatMap((item) => {
    if (!isNode(item)) return [];
    return [item, ...list(item["@graph"]).filter(isNode)];
  });
}

function text(v: unknown, max: number): string | undefined {
  const raw = typeof v === "number" ? String(v) : typeof v === "string" ? v : undefined;
  const trimmed = raw?.trim();
  return trimmed ? truncate(trimmed, max) : undefined;
}

function positiveInt(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v.replace(/,/g, "").trim()) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function employees(v: unknown): OrgData["numberOfEmployees"] {
  const range = typeof v === "string" ? /^\s*([\d,]+)\s*[-–]\s*([\d,]+)\s*$/.exec(v) : null;
  const fields = isNode(v)
    ? { value: positiveInt(v.value), min: positiveInt(v.minValue), max: positiveInt(v.maxValue) }
    : range
      ? { min: positiveInt(range[1]), max: positiveInt(range[2]) }
      : { value: positiveInt(v) };
  const found = Object.fromEntries(Object.entries(fields).filter(([, n]) => n !== undefined));
  return Object.keys(found).length > 0 ? found : undefined;
}

function address(v: unknown): { addressCountry?: string; addressLocality?: string } {
  const node = list(v).find(isNode);
  if (!node) return {};
  const country = isNode(node.addressCountry) ? node.addressCountry.name : node.addressCountry;
  const out: { addressCountry?: string; addressLocality?: string } = {};
  const addressCountry = text(country, 100);
  const addressLocality = text(node.addressLocality, 100);
  if (addressCountry) out.addressCountry = addressCountry;
  if (addressLocality) out.addressLocality = addressLocality;
  return out;
}

function founders(node: Node): string[] {
  return [...list(node.founder), ...list(node.founders)]
    .map((f) => text(isNode(f) ? f.name : f, 120))
    .filter((name): name is string => name !== undefined)
    .slice(0, MAX_FOUNDERS);
}

function orgData(node: Node, url: string): OrgData | undefined {
  const out: OrgData = { url, founders: founders(node) };
  const numberOfEmployees = employees(node.numberOfEmployees);
  const foundingDate = text(node.foundingDate, 40);
  if (numberOfEmployees) out.numberOfEmployees = numberOfEmployees;
  if (foundingDate) out.foundingDate = foundingDate;
  Object.assign(out, address(node.address));
  return Object.keys(out).length > 2 || out.founders.length > 0 ? out : undefined;
}

/** The schema.org organizations a page's JSON-LD describes, with any of the fields willy reads, at most 10. */
export function orgDataOf(html: string, pageUrl: string): OrgData[] {
  const found: OrgData[] = [];
  for (const [, body] of html.matchAll(SCRIPT)) {
    let doc: unknown;
    try {
      doc = JSON.parse(body ?? "");
    } catch {
      continue;
    }
    for (const node of nodesOf(doc)) {
      const org = isOrg(node) ? orgData(node, pageUrl) : undefined;
      if (org) found.push(org);
      if (found.length >= MAX_ORGS) return found;
    }
  }
  return found;
}
