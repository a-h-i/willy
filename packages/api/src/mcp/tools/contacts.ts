import { ContactFieldsSchema } from "@willy/shared";
import { z } from "zod";
import { type ContactSaveOutcome, saveContact } from "../../contacts/save";
import { asJson, type ItemError, invalidItem, itemError, LeadIdInput, saveEach } from "../items";
import { toolResult } from "../results";
import { defineTool } from "../tool";

const field = ContactFieldsSchema.shape;

const ContactItem = z.strictObject({
  leadId: LeadIdInput,
  contactId: z
    .uuid()
    .optional()
    .describe("the id of a contact in get_lead_context's contacts, to edit that person"),
  name: field.name.describe(
    "the person's full name as you found it; required without contactId, and with contactId a rename",
  ),
  title: field.title.describe("the person's job title where you found them; null clears it"),
  roleKinds: field.roleKinds.describe("the roles the person holds; replaces the stored list"),
  email: field.email.describe("an email address the user gave or you found; null clears it"),
  addUrls: field.addUrls.describe("URLs where you found the person, to add (http or https)"),
  removeUrls: field.removeUrls.describe("URLs of this contact to remove, as listed"),
  knownPersonally: field.knownPersonally.describe(
    "true when the user knows the person, so no URL is needed",
  ),
});
type ContactItem = z.output<typeof ContactItem>;

const EXAMPLE = {
  items: [
    {
      leadId: "acme.example",
      contactId: "3f0c2a9e-6b1d-4c8e-9a7f-2d5e8b1c4a60",
      addUrls: ["https://www.linkedin.com/in/jane-doe"],
    },
  ],
};

const editByIdHint = (leadId: string, contactId: string) =>
  `edit that contact instead: save_contacts ${asJson({ items: [{ leadId, contactId }] })}`;

/** The item's refusal with its hint. */
function refusal(item: ContactItem, outcome: Exclude<ContactSaveOutcome, { ok: true }>): ItemError {
  const lead = item.leadId;
  const contactIdsHint = `contact ids for this lead are in get_lead_context ${asJson({ leadIds: [lead] })}`;
  switch (outcome.error) {
    case "not_found":
      return itemError("not_found", `no contact with id ${item.contactId}`, contactIdsHint);
    case "contact_not_of_lead":
      return itemError(
        "contact_not_of_lead",
        `contact ${item.contactId} is not a contact of ${lead}`,
        contactIdsHint,
      );
    case "contact_name_taken":
      return itemError(
        "contact_name_taken",
        "another contact of this lead has that name",
        editByIdHint(lead, outcome.contactId),
        { contactId: outcome.contactId },
      );
    case "contact_hidden":
      return itemError(
        "contact_hidden",
        "a team member hid this person",
        "a team member hid this person; ask the user",
        { contactId: outcome.contactId },
      );
    case "contact_needs_url":
      return itemError(
        "contact_needs_url",
        "a contact needs a URL or knownPersonally: true",
        `add at least one URL where you found the person, or knownPersonally: true: save_contacts ${asJson({ items: [{ leadId: item.leadId, name: "…", addUrls: ["…"] }] })}`,
      );
    case "invalid":
      return invalidItem(outcome.issues, { name: "save_contacts", example: EXAMPLE });
  }
}

export const saveContacts = defineTool({
  name: "save_contacts",
  title: "Save contacts",
  description:
    'Add or edit people at a lead, up to 10 items. Look in get_lead_context\'s contacts first and edit by contactId; without contactId a contact with the same name is updated, not duplicated. URLs are added with addUrls and removed with removeUrls; you never replace the list. A URL you add counts as verified, badged with this token. LinkedIn and X URLs are stored but willy never fetches them. A new contact needs at least one URL where you found the person, or knownPersonally: true; ask the user rather than guess a name. A person a team member hid is refused with contact_hidden: ask the user. Example: { "items": [{ "leadId": "acme.example", "contactId": "…", "addUrls": ["https://www.linkedin.com/in/…"] }] }.',
  annotations: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
  input: z.strictObject({
    items: z
      .array(ContactItem)
      .min(1)
      .max(10)
      .describe("the people to add or edit, each at its lead"),
  }),
  example: EXAMPLE,
  async handler({ items }, ctx) {
    const saved = await saveEach(
      ctx,
      { name: "save_contacts", example: EXAMPLE },
      items,
      async (item, lead) => {
        const { leadId: _, ...save } = item;
        const outcome = await saveContact(ctx.db, lead.companyId, save, ctx.actor, ctx.now);
        if (!("ok" in outcome)) return refusal(item, outcome);
        const { contact } = outcome;
        return {
          ok: true as const,
          contactId: contact.id,
          name: contact.name,
          company: { name: lead.name, domain: lead.domain },
          merged: outcome.merged,
          unchanged: outcome.unchanged,
          urls: contact.urls.map(({ url, kind, verified, scrape }) => ({
            url,
            kind,
            verified,
            scrape,
          })),
        };
      },
    );
    return toolResult({
      items: items.map(({ leadId }, ref) => ({ ref, leadId, ...saved[ref] })),
    });
  },
});
