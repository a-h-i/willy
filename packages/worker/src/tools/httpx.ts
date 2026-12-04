import { z } from "zod";
import { USER_AGENT } from "../net/http";
import { runnerOf, type ToolCtx } from "./ctx";
import { jsonLines } from "./spawn";

const TIMEOUT_MS = 90_000;

const HttpxLine = z.looseObject({
  url: z.string(),
  final_url: z.string().nullish(),
  status_code: z.number().nullish(),
  title: z.string().nullish(),
  webserver: z.string().nullish(),
  cdn_name: z.string().nullish(),
  cdn_type: z.string().nullish(),
  tech: z.array(z.string()).nullish(),
  header: z.record(z.string(), z.unknown()).nullish(),
  tls: z
    .looseObject({
      issuer_org: z.array(z.string()).nullish(),
      issuer_cn: z.string().nullish(),
      tls_version: z.string().nullish(),
      not_after: z.string().nullish(),
    })
    .nullish(),
  failed: z.boolean().nullish(),
});

export type HttpxResult = z.infer<typeof HttpxLine>;

export interface HttpxOptions {
  techDetect: boolean;
  rateLimit: number;
}

/** Probes URLs (following at most five redirects) and returns the reachable ones. */
export async function httpx(
  urls: string[],
  ctx: ToolCtx,
  opts: HttpxOptions,
): Promise<HttpxResult[]> {
  if (urls.length === 0) return [];
  const args = [
    "-json",
    "-silent",
    "-status-code",
    "-title",
    "-web-server",
    "-cdn",
    "-tls-grab",
    "-irh",
    "-follow-redirects",
    // httpx counts requests, not redirects: 6 requests follow at most 5 redirects.
    "-max-redirects",
    "6",
    "-rl",
    String(opts.rateLimit),
    "-timeout",
    "10",
    "-H",
    `User-Agent: ${USER_AGENT}`,
  ];
  if (opts.techDetect) args.push("-tech-detect");
  const { stdout } = await runnerOf(ctx)("httpx", args, {
    signal: ctx.signal,
    stdin: `${urls.join("\n")}\n`,
    timeoutMs: TIMEOUT_MS,
  });
  return jsonLines(stdout, HttpxLine).filter((r) => r.failed !== true);
}
