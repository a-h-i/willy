import { ContactRoleSchema, DraftSaveSchema } from "@willy/shared";
import { z } from "zod";
import { type DraftSaveOutcome, saveDraft } from "../../drafts/save";
import type { DbOrTx } from "../../jobs/queue";
import {
  asJson,
  type ItemError,
  invalidItem,
  itemError,
  LeadIdInput,
  leadNotFound,
  saveEach,
} from "../items";
import { toolResult } from "../results";
import { defineTool } from "../tool";

const ChannelText = (describe: string) => z.string().nullable().optional().describe(describe);

const ChannelsInput = z
  .strictObject({
    email: z
      .strictObject({
        subject: ChannelText("the email's subject"),
        body: ChannelText("the email's body, plain text"),
      })
      .nullable()
      .optional()
      .describe('the email; a part left out is kept, null or "" clears it'),
    linkedinNote: ChannelText("the LinkedIn connection note, plain text"),
    linkedinFollowup: ChannelText("the LinkedIn message after connecting, plain text"),
  })
  .describe(
    'your text per channel; a channel left out is kept from the current version, "" clears it',
  );

const DraftItem = z.strictObject({
  leadId: LeadIdInput,
  serviceSlug: DraftSaveSchema.shape.serviceSlug.describe(
    "the service slug of a suggested slot in get_lead_context",
  ),
  roleKind: ContactRoleSchema.describe("the contact role of a suggested slot in get_lead_context"),
  contactId: z
    .uuid()
    .optional()
    .describe(
      "a contact id from get_lead_context's contacts; left out: the current draft's addressee, else the slot's proposed addressee",
    ),
  channels: ChannelsInput,
  model: DraftSaveSchema.shape.model.describe("your own model name, if you like"),
});
type DraftItem = z.output<typeof DraftItem>;

const EXAMPLE = {
  items: [
    {
      leadId: "acme.example",
      serviceSlug: "pentest",
      roleKind: "technical" as const,
      channels: { email: { subject: "…", body: "…" } },
    },
  ],
};

/** The item's refusal with its hint. */
async function refusal(
  db: DbOrTx,
  item: DraftItem,
  outcome: Exclude<DraftSaveOutcome, { ok: true }>,
): Promise<ItemError> {
  const lead = item.leadId;
  switch (outcome.error) {
    case "not_found":
      if (outcome.what === "lead") return await leadNotFound(db, lead, "save_drafts", EXAMPLE);
      return itemError(
        "not_found",
        `no service with slug ${item.serviceSlug}`,
        `inactive services: get_offer ${asJson({ includeInactive: true })}`,
      );
    case "contact_not_of_lead":
      return itemError(
        "contact_not_of_lead",
        `contact ${item.contactId} is not a contact of ${lead}`,
        `contact ids for this lead are in get_lead_context ${asJson({ leadIds: [lead] })}`,
      );
    case "no_contact":
      return itemError(
        "no_contact",
        "no addressee: no contactId was given, the slot has no draft yet, and the slot has no proposed addressee (no visible contact of this role, or the service does not pass for this lead)",
        `pass contactId of a contact in get_lead_context ${asJson({ leadIds: [lead] })}, or add the person first: save_contacts ${asJson({ items: [{ leadId: lead, name: "…", addUrls: ["…"] }] })}`,
      );
    case "contact_hidden":
      return itemError(
        "contact_hidden",
        "a team member hid the draft's current addressee",
        `pass contactId of a visible contact: get_lead_context ${asJson({ leadIds: [lead] })}`,
        { contactId: outcome.contactId },
      );
    case "too_large":
      return itemError(
        "too_large",
        `channels take ${outcome.bytes} bytes`,
        `channels are at most 64 KB; shorten them and save again: save_drafts ${asJson(EXAMPLE)}`,
        { bytes: outcome.bytes },
      );
    case "invalid":
      return invalidItem(outcome.issues, { name: "save_drafts", example: EXAMPLE });
  }
}

export const saveDrafts = defineTool({
  name: "save_drafts",
  title: "Save drafts",
  description:
    'Save outreach drafts for leads, up to 10 in one call; each save is a new version of its slot (lead × roleKind × service), kept with you as author and this token as via. Take roleKind and serviceSlug from a suggested slot in get_lead_context (any role and service are accepted); unless the user asks for more, draft each lead\'s first suggested slot. channels: email { subject, body }, linkedinNote, linkedinFollowup, plain text; a channel you leave out is kept from the current version, "" clears it. contactId defaults to the current draft\'s addressee, else the slot\'s proposed addressee; any contact of the lead may be chosen. A lead with no contact answers no_contact: add the person with save_contacts first. Set model to your own model name if you like. willy stores what you write as given; the user reviews it before sending. Retrying the same call is safe: it answers unchanged. Advice: subject about 120 characters, LinkedIn connection note within 300; use willy\'s evidence and say where you found the person; plain voice. Example: { "items": [{ "leadId": "acme.example", "serviceSlug": "pentest", "roleKind": "technical", "channels": { "email": { "subject": "…", "body": "…" } } }] }.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.strictObject({
    items: z
      .array(DraftItem)
      .min(1)
      .max(10)
      .describe("the drafts to save, one per slot (lead × roleKind × serviceSlug)"),
  }),
  example: EXAMPLE,
  async handler({ items }, ctx) {
    const saved = await saveEach(
      ctx,
      { name: "save_drafts", example: EXAMPLE },
      items,
      async (item, lead) => {
        const { leadId: _, ...save } = item;
        const outcome = await saveDraft(ctx.db, lead.companyId, save, ctx.actor, ctx.now);
        if (!("ok" in outcome)) return await refusal(ctx.db, item, outcome);
        const { draft } = outcome;
        return {
          ok: true as const,
          draftId: draft.id,
          company: { name: lead.name, domain: lead.domain },
          service: draft.service,
          addressee: { id: draft.contact.id, name: draft.contact.name },
          supersededDraftId: outcome.supersededId,
          unchanged: outcome.unchanged,
          emailWords: draft.emailWords,
        };
      },
    );
    return toolResult({
      items: items.map(({ leadId, serviceSlug, roleKind }, ref) => ({
        ref,
        leadId,
        serviceSlug,
        roleKind,
        ...saved[ref],
      })),
    });
  },
});
