import { z } from "zod";
import { type ResolvedLead, resolveLeads } from "./leads";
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

export const leadNotFound = (leadId: string) =>
  itemError(
    "not_found",
    `no lead with id ${leadId}`,
    `lead ids come from get_ready_leads: get_ready_leads ${asJson({ q: "acme" })}`,
  );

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

/** Saves each item in order, each through `save` in its own transaction once its lead resolves; an unknown lead is not_found and a thrown save is internal, for that item only. */
export async function saveEach<I extends { leadId: string }, R extends object>(
  ctx: ToolContext,
  tool: string,
  items: I[],
  save: (item: I, lead: ResolvedLead) => Promise<R | ItemError>,
): Promise<(R | ItemError)[]> {
  const leads = await resolveLeads(
    ctx.db,
    items.map((i) => i.leadId),
  );
  const results: (R | ItemError)[] = [];
  for (const [ref, item] of items.entries()) {
    const lead = leads.get(item.leadId);
    if (!lead) {
      results.push(leadNotFound(item.leadId));
      continue;
    }
    try {
      const result = await save(item, lead);
      const outcome = "error" in result ? result.error : "ok";
      ctx.logger.debug(
        { tool, ref, companyId: lead.companyId, tokenId: ctx.actor.tokenId, outcome },
        "mcp item",
      );
      results.push(result);
    } catch (err) {
      ctx.logger.error(
        { ...failureOf(err), tool, ref, companyId: lead.companyId, tokenId: ctx.actor.tokenId },
        "mcp item failed",
      );
      results.push(itemError("internal", "the save failed", "retry this item"));
    }
  }
  return results;
}
