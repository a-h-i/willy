import { isIP } from "node:net";
import type { CloudProvider, CloudRangesPayload, CloudRangesResult } from "@willy/shared";
import { z } from "zod";
import { politeFetch } from "../net/http";

export const AWS_IP_RANGES_URL = "https://ip-ranges.amazonaws.com/ip-ranges.json";
export const GCP_CLOUD_URL = "https://www.gstatic.com/ipranges/cloud.json";
export const AZURE_SERVICE_TAGS_DIR = "7/1/D/71D86715-5596-4529-9B13-DA13A5DE5B63";

const AZURE_PROBE_DAYS = 14;
const AZURE_TAG = "AzureCloud.";
/** The answers Microsoft gives for a date with no file. */
const MISSING_DAY = new Set([400, 404]);
const MAX_LABEL = 100;
const DAY_MS = 86_400_000;

type Range = CloudRangesResult["ranges"][number];

export interface CloudRangesCtx {
  signal: AbortSignal;
  log: (msg: string) => void;
  fetch?: typeof fetch;
  spacingMs?: number;
  now?: () => Date;
}

const AwsFileSchema = z.object({
  syncToken: z.string(),
  prefixes: z.array(z.object({ ip_prefix: z.string(), region: z.string(), service: z.string() })),
  ipv6_prefixes: z.array(
    z.object({ ipv6_prefix: z.string(), region: z.string(), service: z.string() }),
  ),
});

const GcpFileSchema = z.object({
  syncToken: z.string(),
  prefixes: z.array(
    z.object({
      ipv4Prefix: z.string().optional(),
      ipv6Prefix: z.string().optional(),
      service: z.string(),
      scope: z.string(),
    }),
  ),
});

const AzureFileSchema = z.object({
  changeNumber: z.number().int(),
  values: z.array(
    z.object({
      name: z.string(),
      properties: z.object({ addressPrefixes: z.array(z.string()) }),
    }),
  ),
});

/** The 32-bit value of a dotted IPv4 address. */
function ipv4Value(address: string): bigint {
  return address.split(".").reduce((acc, octet) => (acc << 8n) | BigInt(octet), 0n);
}

/** The 128-bit value of an IPv6 address, an embedded IPv4 tail included. */
function ipv6Value(address: string): bigint {
  const [head = "", tail] = address.split("::");
  const groups = (part: string) => {
    if (part === "") return [];
    const parts = part.split(":");
    const last = parts.at(-1) ?? "";
    if (!last.includes(".")) return parts.map((g) => BigInt(`0x${g}`));
    const v4 = ipv4Value(last);
    return [...parts.slice(0, -1).map((g) => BigInt(`0x${g}`)), v4 >> 16n, v4 & 0xffffn];
  };
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const all = [...left, ...Array(8 - left.length - right.length).fill(0n), ...right];
  return all.reduce((acc, group) => (acc << 16n) | group, 0n);
}

/** An IPv6 value in RFC 5952 text: lower-case hex, the longest run of two or more zero groups as `::`. */
function ipv6Text(value: bigint): string {
  const groups = Array.from({ length: 8 }, (_, i) =>
    Number((value >> BigInt(112 - 16 * i)) & 0xffffn),
  );
  let best = { start: -1, length: 1 };
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > best.length) best = { start: i, length: j - i };
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best.start < 0) return hex.join(":");
  const before = hex.slice(0, best.start).join(":");
  const after = hex.slice(best.start + best.length).join(":");
  return `${before}::${after}`;
}

/** The prefix as its network in canonical text, host bits cleared; null when it does not parse. */
export function networkOf(prefix: string): string | null {
  const match = /^([^/%\s]+)\/(\d{1,3})$/.exec(prefix.trim());
  if (!match) return null;
  const [, address = "", lengthText = ""] = match;
  const family = isIP(address);
  const length = Number(lengthText);
  if (family === 4) {
    if (length > 32) return null;
    const mask = length === 0 ? 0n : ((1n << BigInt(length)) - 1n) << BigInt(32 - length);
    const network = ipv4Value(address) & mask;
    const octets = [24n, 16n, 8n, 0n].map((shift) => String((network >> shift) & 0xffn));
    return `${octets.join(".")}/${length}`;
  }
  if (family === 6) {
    if (length > 128) return null;
    const mask = length === 0 ? 0n : ((1n << BigInt(length)) - 1n) << BigInt(128 - length);
    return `${ipv6Text(ipv6Value(address) & mask)}/${length}`;
  }
  return null;
}

/** Normalised ranges, each `(prefix, region, service)` once; unparsable prefixes and over-long labels dropped. */
function collect(entries: Iterable<{ prefix: string; region: string; service: string }>): Range[] {
  const seen = new Set<string>();
  const ranges: Range[] = [];
  for (const entry of entries) {
    const prefix = networkOf(entry.prefix);
    if (!prefix) continue;
    const { region, service } = entry;
    if (!region || !service || region.length > MAX_LABEL || service.length > MAX_LABEL) continue;
    const key = `${prefix}|${region}|${service}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ranges.push({ prefix, region, service });
  }
  return ranges;
}

async function getJson(url: string, ctx: CloudRangesCtx): Promise<unknown> {
  const res = await politeFetch(url, {
    signal: ctx.signal,
    fetch: ctx.fetch,
    spacingMs: ctx.spacingMs,
  });
  if (!res.ok) {
    await res.body?.cancel();
    throw new Error(`GET ${url} failed with HTTP ${res.status}`);
  }
  return res.json();
}

async function aws(ctx: CloudRangesCtx) {
  const file = AwsFileSchema.parse(await getJson(AWS_IP_RANGES_URL, ctx));
  const v4 = file.prefixes.map((p) => ({ ...p, prefix: p.ip_prefix }));
  const v6 = file.ipv6_prefixes.map((p) => ({ ...p, prefix: p.ipv6_prefix }));
  const amazon = [...v4, ...v6].filter((p) => p.service === "AMAZON");
  return { version: file.syncToken, ranges: collect(amazon) };
}

async function gcp(ctx: CloudRangesCtx) {
  const file = GcpFileSchema.parse(await getJson(GCP_CLOUD_URL, ctx));
  const entries = file.prefixes.map((p) => ({
    prefix: p.ipv4Prefix ?? p.ipv6Prefix ?? "",
    region: p.scope,
    service: p.service,
  }));
  return { version: file.syncToken, ranges: collect(entries) };
}

const dayOf = (date: Date) => date.toISOString().slice(0, 10).replaceAll("-", "");

/** The newest dated service tags file from today back 14 days; a 400 or 404 moves to the day before, any other failure throws. */
async function azureFile(ctx: CloudRangesCtx): Promise<unknown> {
  const today = (ctx.now ?? (() => new Date()))();
  for (let back = 0; back <= AZURE_PROBE_DAYS; back++) {
    const day = dayOf(new Date(today.getTime() - back * DAY_MS));
    const url = `https://download.microsoft.com/download/${AZURE_SERVICE_TAGS_DIR}/ServiceTags_Public_${day}.json`;
    const res = await politeFetch(url, {
      signal: ctx.signal,
      fetch: ctx.fetch,
      spacingMs: ctx.spacingMs,
    });
    if (res.status === 200) return res.json();
    await res.body?.cancel();
    if (!MISSING_DAY.has(res.status)) throw new Error(`GET ${url} failed with HTTP ${res.status}`);
  }
  throw new Error(`no Azure service tags file in the last ${AZURE_PROBE_DAYS} days`);
}

async function azure(ctx: CloudRangesCtx) {
  const file = AzureFileSchema.parse(await azureFile(ctx));
  const entries = file.values
    .filter((tag) => tag.name.startsWith(AZURE_TAG))
    .flatMap((tag) =>
      tag.properties.addressPrefixes.map((prefix) => ({
        prefix,
        region: tag.name.slice(AZURE_TAG.length),
        service: "AzureCloud",
      })),
    );
  return { version: String(file.changeNumber), ranges: collect(entries) };
}

const READERS: Record<
  CloudProvider,
  (ctx: CloudRangesCtx) => Promise<Omit<CloudRangesResult, "provider">>
> = {
  aws,
  azure,
  gcp,
};

/** The provider's published ranges and the version its file names. */
export async function cloudRanges(
  payload: CloudRangesPayload,
  ctx: CloudRangesCtx,
): Promise<CloudRangesResult> {
  const { version, ranges } = await READERS[payload.provider](ctx);
  ctx.log(`${payload.provider} ranges ${version}: ${ranges.length}`);
  return { provider: payload.provider, version, ranges };
}
