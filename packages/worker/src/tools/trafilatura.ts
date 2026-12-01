import { z } from "zod";
import { runnerOf, type ToolCtx } from "./ctx";

const TIMEOUT_MS = 30_000;

const Extracted = z.object({ title: z.string().nullable(), text: z.string() });

/** Extracts the main text and title of an HTML document. */
export async function trafilatura(
  html: string,
  ctx: ToolCtx,
): Promise<{ title: string | null; text: string }> {
  const { stdout } = await runnerOf(ctx)("willy-trafilatura", [], {
    signal: ctx.signal,
    stdin: html,
    timeoutMs: TIMEOUT_MS,
  });
  return Extracted.parse(JSON.parse(stdout));
}
