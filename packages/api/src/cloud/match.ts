import {
  CLOUD_PROVIDER_NAMES,
  type CloudArea,
  type CloudProvider,
  type Signal,
  signalKey,
} from "@willy/shared";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { cloudRanges, companyAddresses, signals } from "../db/schema";
import { canonical } from "../flows/merge";
import { stampStep, writeSignals } from "../flows/signals";
import type { Tx } from "../jobs/queue";

type CloudHost = Extract<Signal, { type: "cloud_host" }>;

interface CloudMatch extends Record<string, unknown> {
  company_id: string;
  provider: CloudProvider;
  region: string;
  area: CloudArea;
  host: string;
  ip: string;
  observed_at: string;
}

/** Each address's longest matching range, collapsed to one row per company, provider, region, area and host with its lowest address and latest observation. */
export function cloudMatchSql(scope: { companyId: string } | { provider: CloudProvider }): SQL {
  const a = companyAddresses;
  const r = cloudRanges;
  const inner = "companyId" in scope ? sql`WHERE ${a.companyId} = ${scope.companyId}` : sql``;
  const outer = "provider" in scope ? sql`WHERE m.provider = ${scope.provider}` : sql``;
  return sql`
    SELECT m.company_id, m.provider, m.region, m.area, m.host,
      host(min(m.ip)) AS ip, max(m.observed_at) AS observed_at
    FROM (
      SELECT DISTINCT ON (${a.companyId}, ${a.host}, ${a.ip})
        ${a.companyId} AS company_id, ${a.host} AS host, ${a.ip} AS ip,
        ${a.observedAt} AS observed_at, ${r.provider} AS provider, ${r.region} AS region,
        ${r.area} AS area
      FROM ${a} JOIN ${r} ON ${r.prefix} >>= ${a.ip}
      ${inner}
      ORDER BY ${a.companyId}, ${a.host}, ${a.ip}, masklen(${r.prefix}) DESC
    ) m
    ${outer}
    GROUP BY m.company_id, m.provider, m.region, m.area, m.host
    ORDER BY m.company_id, m.provider, m.region, m.host`;
}

/** An address with all but its first two IPv4 octets or IPv6 groups replaced by `x`. */
function maskAddress(ip: string): string {
  if (!ip.includes(":"))
    return ip
      .split(".")
      .map((part, i) => (i < 2 ? part : "x"))
      .join(".");
  const [left = "", right] = ip.split("::");
  const head = left === "" ? [] : left.split(":");
  const tail = right === undefined || right === "" ? [] : right.split(":");
  const groups = [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail];
  return groups.map((group, i) => (i < 2 ? group : "x")).join(":");
}

function cloudSignal(m: CloudMatch): CloudHost {
  const provider = CLOUD_PROVIDER_NAMES[m.provider];
  const record = m.ip.includes(":") ? "AAAA" : "A";
  return {
    type: "cloud_host",
    step: "cloud",
    url: `https://${m.host}`,
    observedAt: new Date(m.observed_at).toISOString(),
    strength: m.area === "edge" ? "medium" : "strong",
    evidence: `${record} ${maskAddress(m.ip)} in ${provider} ${m.region}`,
    value: { provider, region: m.region, area: m.area, host: m.host },
  };
}

/** Rewrites the company's `cloud` signals (in key order, under the pass's company lock) from its addresses' matches when their keys or values changed, and stamps the step either way; true when it rewrote them. */
export async function mergeCloud(tx: Tx, companyId: string, now: Date): Promise<boolean> {
  const matches = await tx.execute<CloudMatch>(cloudMatchSql({ companyId }));
  const merged = matches.map(cloudSignal);
  const stored = await tx
    .select({ key: signals.key, value: signals.value })
    .from(signals)
    .where(and(eq(signals.companyId, companyId), eq(signals.step, "cloud")));
  const storedValues = new Map(stored.map((s) => [s.key, canonical(s.value)]));
  const changed =
    merged.length !== stored.length ||
    merged.some((m) => storedValues.get(signalKey(m)) !== canonical(m.value));
  if (changed) await writeSignals(tx, companyId, "cloud", merged, null);
  await stampStep(tx, companyId, "cloud", now);
  return changed;
}
