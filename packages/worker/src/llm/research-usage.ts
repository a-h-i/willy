import { parseBrief, type ResearchUsage } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import { FinalFailure } from "../retry";
import type { ResearchAnswer } from "./provider";

const RESEARCH_ATTEMPTS = 2;

/** Two research usages added up; cached tokens only when either reports them. */
export function addUsage(a: ResearchUsage, b: ResearchUsage): ResearchUsage {
  const serverToolUse = { ...a.serverToolUse };
  for (const [name, n] of Object.entries(b.serverToolUse)) {
    serverToolUse[name] = (serverToolUse[name] ?? 0) + n;
  }
  const cached =
    a.cachedTokens === undefined && b.cachedTokens === undefined
      ? undefined
      : (a.cachedTokens ?? 0) + (b.cachedTokens ?? 0);
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    ...(cached !== undefined && { cachedTokens: cached }),
    serverToolUse,
  };
}

/** The first of up to two answers whose brief cites a source, with the usage of all of them; a final "empty brief" after two without. */
export async function askUntilSourced(
  once: () => Promise<{ text: string; annotations: unknown[]; usage: ResearchUsage }>,
  log: Logger,
  model: string,
): Promise<ResearchAnswer> {
  const started = performance.now();
  let usage: ResearchUsage | undefined;
  for (let attempt = 0; attempt < RESEARCH_ATTEMPTS; attempt++) {
    const answer = await once();
    usage = usage ? addUsage(usage, answer.usage) : answer.usage;
    const brief = parseBrief(answer.text, answer.annotations);
    if (brief.sources.length === 0) continue;
    return { ...brief, usage, seconds: (performance.now() - started) / 1000 };
  }
  log.debug({ model, attempts: RESEARCH_ATTEMPTS, ...usage }, "empty brief");
  throw new FinalFailure("empty brief");
}
