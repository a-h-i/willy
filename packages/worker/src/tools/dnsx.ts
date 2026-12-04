import { readFileSync } from "node:fs";
import { z } from "zod";
import { runnerOf, type ToolCtx } from "./ctx";
import { jsonLines } from "./spawn";

const TIMEOUT_MS = 60_000;

const list = z.array(z.string()).nullish();
const DnsxLine = z.looseObject({
  host: z.string(),
  mx: list,
  txt: list,
  ns: list,
  cname: list,
  a: list,
  aaaa: list,
  all: list,
  status_code: z.string().nullish(),
});

const Ip = z.union([z.ipv4(), z.ipv6()]);

export interface DnsxResult {
  mx: { priority: string; host: string }[];
  txt: string[];
  ns: string[];
  cname: { host: string; target: string }[];
  addresses: { host: string; ip: string }[];
  /** dnsx printed a line for the apex. */
  apexAnswered: boolean;
}

const hostName = (value: string) =>
  value
    .trim()
    .replace(/^\d+\s+/, "")
    .replace(/\.$/, "")
    .toLowerCase();

/** A TXT value with its surrounding quotes removed and split strings joined. */
const txtValue = (value: string) => value.replace(/"\s+"/g, "").replace(/^"|"$/g, "");

/** MX priorities by host from the answer lines ("name\tttl\tIN\tMX\t10 host."). */
const mxPriorities = (all: string[]) =>
  new Map(
    all.flatMap((record) => {
      const match = /\tMX\t(\d+)\s+(\S+)$/.exec(record.trim());
      return match?.[1] && match[2] ? [[hostName(match[2]), match[1]] as const] : [];
    }),
  );

const resolverCache = new Map<string, string[]>();

/** The `-r` arguments naming the nameservers of a resolv.conf, read once per path; none when the file or its nameservers are missing. */
function resolverArgs(ctx: ToolCtx): string[] {
  const path = ctx.resolvConf ?? "/etc/resolv.conf";
  let servers = resolverCache.get(path);
  if (!servers) {
    try {
      servers = [...readFileSync(path, "utf8").matchAll(/^\s*nameserver\s+(\S+)/gm)].map(
        (m) => m[1] as string,
      );
    } catch {
      servers = [];
    }
    resolverCache.set(path, servers);
  }
  return servers.length > 0 ? ["-r", servers.join(",")] : [];
}

const unique = (values: string[]) => [...new Set(values)];

/** Resolves each host and returns those with an A, AAAA or CNAME answer, with their CNAME targets. */
export async function resolveHosts(
  hosts: string[],
  ctx: ToolCtx,
): Promise<{ resolved: string[]; cname: { host: string; target: string }[] }> {
  if (hosts.length === 0) return { resolved: [], cname: [] };
  const { stdout } = await runnerOf(ctx)(
    "dnsx",
    [...resolverArgs(ctx), "-json", "-silent", "-resp", "-a", "-aaaa", "-cname"],
    {
      signal: ctx.signal,
      stdin: `${hosts.join("\n")}\n`,
      timeoutMs: TIMEOUT_MS,
    },
  );
  const resolved: string[] = [];
  const cname: { host: string; target: string }[] = [];
  for (const line of jsonLines(stdout, DnsxLine)) {
    const host = hostName(line.host);
    const targets = (line.cname ?? []).map(hostName).filter(Boolean);
    if (targets.length > 0 || (line.a ?? []).length > 0 || (line.aaaa ?? []).length > 0) {
      resolved.push(host);
    }
    for (const target of targets) cname.push({ host, target });
  }
  return { resolved: unique(resolved), cname };
}

/** Looks up MX, TXT, NS, CNAME, A and AAAA records of the apex and its www host. */
export async function dnsx(domain: string, ctx: ToolCtx): Promise<DnsxResult> {
  const { stdout } = await runnerOf(ctx)(
    "dnsx",
    [
      ...resolverArgs(ctx),
      ...["-json", "-silent", "-resp", "-a", "-aaaa", "-mx", "-txt", "-ns", "-cname"],
    ],
    { signal: ctx.signal, stdin: `${domain}\nwww.${domain}\n`, timeoutMs: TIMEOUT_MS },
  );
  const out: DnsxResult = {
    mx: [],
    txt: [],
    ns: [],
    cname: [],
    addresses: [],
    apexAnswered: false,
  };
  for (const line of jsonLines(stdout, DnsxLine)) {
    const host = hostName(line.host);
    if (host === domain) {
      out.apexAnswered = true;
      const priorities = mxPriorities(line.all ?? []);
      for (const record of line.mx ?? []) {
        const host = hostName(record);
        if (host) out.mx.push({ priority: priorities.get(host) ?? "", host });
      }
      out.txt.push(...(line.txt ?? []).map(txtValue));
      out.ns.push(...(line.ns ?? []).map(hostName).filter(Boolean));
    }
    for (const target of line.cname ?? []) out.cname.push({ host, target: hostName(target) });
    if (host === domain || host === `www.${domain}`) {
      for (const ip of [...(line.a ?? []), ...(line.aaaa ?? [])]) {
        if (Ip.safeParse(ip).success) out.addresses.push({ host, ip });
      }
    }
  }
  return {
    mx: [...new Map(out.mx.map((m) => [`${m.priority} ${m.host}`, m])).values()],
    txt: unique(out.txt),
    ns: unique(out.ns),
    cname: out.cname.filter((c) => c.target),
    addresses: [...new Map(out.addresses.map((a) => [`${a.host} ${a.ip}`, a])).values()],
    apexAnswered: out.apexAnswered,
  };
}

/** The TXT values at `_dmarc.<domain>`: `[]` when none exist, undefined when the lookup gave no usable answer. */
export async function dmarcRecords(domain: string, ctx: ToolCtx): Promise<string[] | undefined> {
  const name = `_dmarc.${domain}`;
  const lookup = async (args: string[]) => {
    const { stdout } = await runnerOf(ctx)("dnsx", [...resolverArgs(ctx), ...args], {
      signal: ctx.signal,
      stdin: `${name}\n`,
      timeoutMs: TIMEOUT_MS,
    });
    return jsonLines(stdout, DnsxLine).find((line) => hostName(line.host) === name);
  };
  const withTxt = await lookup(["-json", "-silent", "-resp", "-txt", "-rcode", "noerror,nxdomain"]);
  if (withTxt?.status_code === "NOERROR" && withTxt.txt?.length) return withTxt.txt.map(txtValue);
  // With -txt dnsx prints nothing for a name without TXT, so ask for the default record to tell missing from unknown.
  const plain = await lookup(["-json", "-silent", "-rcode", "noerror,nxdomain"]);
  if (plain?.status_code === "NXDOMAIN" || plain?.status_code === "NOERROR") return [];
  return undefined;
}
