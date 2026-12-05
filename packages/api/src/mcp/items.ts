import { z } from "zod";
import type { DbOrTx } from "../jobs/queue";
import { leadCandidates, type ResolvedLead, resolveLeads } from "./leads";
import { failureOf } from "./results";
import type { ToolContext } from "./tool";

/** One batch item's refusal: `{ ok: false, error, message, hint, ...extra }`. */
export type ItemError = { ok: false; error: string; message: string; hint: string } & Record<
  string,
  unknown
>;

export const itemError = (
  error: string,
  message: string,
  hint: string,
  extra: object = {},
): ItemError => ({ ok: false, error, message, hint, ...extra });

/** A tool input or example as compact JSON, for hints. */
export const asJson = (value: unknown) => JSON.stringify(value);

/** A lead id field of a write item. */
export const LeadIdInput = z
  .string()
  .trim()
  .min(1)
  .describe("the lead's company id or domain, from get_ready_leads or get_lead_context");

/** A lead id's not_found refusal, listing the up to three leads whose company names come closest to it. */
export async function leadNotFound(
  db: DbOrTx,
  leadId: string,
  tool: string,
  example?: { items: object[] } | { leadId: string; fields: string[] },
): Promise<ItemError> {
  const candidates = await leadCandidates(db, leadId);
  const [first] = candidates;
  const retry = !example
    ? { leadIds: [first?.leadId] }
    : "items" in example
      ? { items: [{ ...example.items[0], leadId: first?.leadId }] }
      : { ...example, leadId: first?.leadId };
  const hint = first
    ? `did you mean one of these? retry ${tool} with its id, like ${tool} ${asJson(retry)}`
    : `lead ids come from get_ready_leads: get_ready_leads ${asJson({ q: leadId })}`;
  return itemError("not_found", `no lead with id ${leadId}`, hint, { leadId, candidates });
}

/** A save refusal's `invalid` issues as an item error with each field and the tool's example. */
export const invalidItem = (
  issues: { path: (string | number)[]; message: string }[],
  tool: { name: string; example: unknown },
) => {
  const fields = issues.map((i) => ({ field: i.path.join("."), message: i.message }));
  return itemError(
    "invalid",
    fields.map((f) => `\`${f.field}\`: ${f.message}`).join("; "),
    `example: ${tool.name} ${asJson(tool.example)}`,
    { fields },
  );
};

/** Saves each item in order through `save`; a refusal or throw answers that item only, and a throw is logged with `ids` and the cause. */
export async function eachItem<I, R extends object>(
  ctx: ToolContext,
  tool: string,
  items: I[],
  ids: (item: I) => Record<string, string | undefined>,
  save: (item: I) => Promise<R | ItemError>,
): Promise<(R | ItemError)[]> {
  const results: (R | ItemError)[] = [];
  for (const [ref, item] of items.entries()) {
    const logged = { tool, ref, ...ids(item), tokenId: ctx.actor.tokenId };
    try {
      const result = await save(item);
      const outcome = "error" in result ? result.error : "ok";
      ctx.logger.debug({ ...logged, outcome }, "mcp item");
      results.push(result);
    } catch (err) {
      ctx.logger.error({ ...failureOf(err), ...logged }, "mcp item failed");
      results.push(itemError("internal", "the save failed", "retry this item"));
    }
  }
  return results;
}

/** Saves each item at its lead through `eachItem` once every lead resolves in one query; an unknown lead is not_found for that item. */
export async function saveEach<I extends { leadId: string }, R extends object>(
  ctx: ToolContext,
  tool: { name: string; example: { items: object[] } },
  items: I[],
  save: (item: I, lead: ResolvedLead) => Promise<R | ItemError>,
): Promise<(R | ItemError)[]> {
  const leads = await resolveLeads(
    ctx.db,
    items.map((i) => i.leadId),
  );
  return eachItem(
    ctx,
    tool.name,
    items,
    (item) => ({ companyId: leads.get(item.leadId)?.companyId }),
    async (item) => {
      const lead = leads.get(item.leadId);
      return lead ? save(item, lead) : leadNotFound(ctx.db, item.leadId, tool.name, tool.example);
    },
  );
}
