import {
  BT10_LABELS,
  cpvLabel,
  FACTS_TIERS,
  FactsNodeDataSchema,
  type FlowNode,
  KEYWORD_WEIGHTS,
  type KeywordOrigin,
  keywordText,
  MAX_KEYWORDS,
  type TenderSignal,
} from "@willy/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { firstPassPriority } from "../companies/first-pass";
import { companyKeywords, companySources, flowResults, signals } from "../db/schema";
import type { Tx } from "../jobs/queue";
import { queueMissingEmbeds } from "./embeds";

export interface Keyword {
  text: string;
  origin: KeywordOrigin;
  weight: number;
}

/** Facts tiers answered by a model, whose `industry` findings are keywords. */
const MODEL_TIERS = FACTS_TIERS.filter((tier) => !["site", "wikidata"].includes(tier));

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A tender's keywords: for a buyer its activity's label, else the labels of its CPV codes; for a winner only the CPV labels, since the activity is the buyer's. */
function tenderTexts(value: TenderSignal["value"]): string[] {
  const activity =
    value.role !== "buyer" || value.activity === undefined
      ? undefined
      : BT10_LABELS[value.activity];
  if (activity) return [activity];
  return value.cpv.flatMap((code) => cpvLabel(code) ?? []);
}

/** The company's keywords from its site and Wikidata rows, its model tiers' industry findings, its tender signals and its source tags; each origin's texts once (case folded), the top 30 by weight, then text. */
export async function buildKeywords(tx: Tx, companyId: string): Promise<Keyword[]> {
  const nodes: FlowNode[] = ["site", "wikidata", ...MODEL_TIERS];
  const results = await tx
    .select({ node: flowResults.node, data: flowResults.data })
    .from(flowResults)
    .where(and(eq(flowResults.companyId, companyId), inArray(flowResults.node, nodes)))
    .orderBy(asc(flowResults.node));
  const tenders = await tx
    .select({ value: signals.value })
    .from(signals)
    .where(
      and(
        eq(signals.companyId, companyId),
        eq(signals.step, "tenders"),
        eq(signals.type, "tender"),
      ),
    )
    .orderBy(asc(signals.key));
  const links = await tx
    .select({ facts: companySources.facts })
    .from(companySources)
    .where(eq(companySources.companyId, companyId))
    .orderBy(asc(companySources.sourceId));

  const raw: [KeywordOrigin, string][] = [];
  for (const { node, data } of results) {
    const parsed = FactsNodeDataSchema.safeParse(data);
    if (!parsed.success) continue;
    if (node === "site" || node === "wikidata") {
      const origin = node === "site" ? "site_meta" : "wikidata";
      for (const text of parsed.data.keywords) raw.push([origin, text]);
      continue;
    }
    for (const f of parsed.data.findings) {
      if (f.kind === "industry") raw.push(["facts_model", f.value.phrase]);
    }
  }
  for (const { value } of tenders) {
    for (const text of tenderTexts(value as TenderSignal["value"])) raw.push(["tender", text]);
  }
  for (const { facts } of links) for (const tag of facts.tags ?? []) raw.push(["source_tag", tag]);

  const seen = new Set<string>();
  const keywords: Keyword[] = [];
  for (const [origin, text] of raw) {
    const kept = keywordText(text);
    const id = `${origin}\u0000${kept?.toLowerCase()}`;
    if (kept === null || seen.has(id)) continue;
    seen.add(id);
    keywords.push({ text: kept, origin, weight: KEYWORD_WEIGHTS[origin] });
  }
  return keywords
    .sort((a, b) => b.weight - a.weight || compare(a.text, b.text) || compare(a.origin, b.origin))
    .slice(0, MAX_KEYWORDS);
}

const identity = (k: Keyword) => `${k.origin}\u0000${k.text}\u0000${Math.fround(k.weight)}`;

/** Rebuilds the company's keywords under the pass's company lock, the only writer of its rows: replaces them when they differ, then queues embeds for texts without a vector, at the first pass's priority while it runs; moves neither `merge_seq` nor `last_enriched_at`. True when it replaced them. */
export async function mergeKeywords(tx: Tx, companyId: string, now: Date): Promise<boolean> {
  const built = await buildKeywords(tx, companyId);
  const stored = await tx
    .select({
      text: companyKeywords.text,
      origin: companyKeywords.origin,
      weight: companyKeywords.weight,
    })
    .from(companyKeywords)
    .where(eq(companyKeywords.companyId, companyId));
  const storedIds = new Set(stored.map(identity));
  const changed = built.length !== stored.length || built.some((k) => !storedIds.has(identity(k)));
  if (changed) {
    await tx.delete(companyKeywords).where(eq(companyKeywords.companyId, companyId));
    const rows = built
      .map((k) => ({ companyId, ...k }))
      .sort((a, b) => compare(a.origin, b.origin) || compare(a.text, b.text));
    if (rows.length > 0) await tx.insert(companyKeywords).values(rows);
  }
  await queueMissingEmbeds(
    tx,
    built.map((k) => k.text),
    now,
    await firstPassPriority(tx, companyId, 0),
  );
  return changed;
}
