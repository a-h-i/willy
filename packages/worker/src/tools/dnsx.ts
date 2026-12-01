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
});

export interface DnsxResult {
  mx: string[];
  txt: string[];
  ns: string[];
  cname: { host: string; target: string }[];
}

const hostName = (value: string) =>
  value
    .trim()
    .replace(/^\d+\s+/, "")
    .replace(/\.$/, "")
    .toLowerCase();

/** A TXT value with its surrounding quotes removed and split strings joined. */
const txtValue = (value: string) => value.replace(/"\s+"/g, "").replace(/^"|"$/g, "");

const unique = (values: string[]) => [...new Set(values)];

/** Looks up MX, TXT, NS and CNAME records of the apex and its www host. */
export async function dnsx(domain: string, ctx: ToolCtx): Promise<DnsxResult> {
  const { stdout } = await runnerOf(ctx)(
    "dnsx",
    ["-json", "-silent", "-resp", "-a", "-mx", "-txt", "-ns", "-cname"],
    { signal: ctx.signal, stdin: `${domain}\nwww.${domain}\n`, timeoutMs: TIMEOUT_MS },
  );
  const out: DnsxResult = { mx: [], txt: [], ns: [], cname: [] };
  for (const line of jsonLines(stdout, DnsxLine)) {
    const host = hostName(line.host);
    if (host === domain) {
      out.mx.push(...(line.mx ?? []).map(hostName).filter(Boolean));
      out.txt.push(...(line.txt ?? []).map(txtValue));
      out.ns.push(...(line.ns ?? []).map(hostName).filter(Boolean));
    }
    for (const target of line.cname ?? []) out.cname.push({ host, target: hostName(target) });
  }
  return {
    mx: unique(out.mx),
    txt: unique(out.txt),
    ns: unique(out.ns),
    cname: out.cname.filter((c) => c.target),
  };
}
