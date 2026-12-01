import { z } from "zod";
import { runnerOf, type ToolCtx } from "./ctx";
import { jsonLines } from "./spawn";

const TIMEOUT_MS = 180_000;
const MAX_HOSTS = 2000;

const SubfinderLine = z.looseObject({ host: z.string() });

/** Passive, keyless subdomain enumeration; returns up to 2000 lower-cased unique hosts. */
export async function subfinder(domain: string, ctx: ToolCtx): Promise<string[]> {
  const { stdout } = await runnerOf(ctx)(
    "subfinder",
    ["-silent", "-json", "-timeout", "30", "-max-time", "2", "-d", domain],
    { signal: ctx.signal, timeoutMs: TIMEOUT_MS, maxLines: MAX_HOSTS },
  );
  const hosts = jsonLines(stdout, SubfinderLine).map((l) => l.host.trim().toLowerCase());
  return [...new Set(hosts)];
}
