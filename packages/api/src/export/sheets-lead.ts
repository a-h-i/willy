import { OutdatedReasonSchema } from "@willy/shared";
import { col, leadSheet } from "./lead-sheet";
import type { ExportLead, ExportSnapshot } from "./read";
import { type Cell, cellText, type Sheet } from "./workbook";

const text = (s: string | null | undefined): Cell =>
  s === null || s === undefined ? null : cellText(s);

function contactRows(lead: ExportLead): Cell[][] {
  return lead.contacts.contacts.flatMap((c) => {
    const base: Cell[] = [
      c.id,
      text(c.name),
      text(c.title),
      c.roleKinds.join(", "),
      text(c.email),
      c.knownPersonally,
    ];
    if (c.urls.length === 0) return [[...base, null, null, null]];
    return c.urls.map((u): Cell[] => [...base, text(u.url), u.kind, u.verified]);
  });
}

function contactUrlSourceRows(lead: ExportLead): Cell[][] {
  return lead.contacts.contacts.flatMap((c) =>
    c.urls.flatMap((u) =>
      u.sources.map((s): Cell[] => [c.id, text(u.url), s.source, text(s.label), s.seenAt]),
    ),
  );
}

const draftedSlots = (lead: ExportLead) =>
  [...lead.slots.suggested, ...lead.slots.noLongerSuggested].flatMap((slot) =>
    slot.current ? [{ slot, d: slot.current }] : [],
  );

function draftRows(lead: ExportLead): Cell[][] {
  const visible = new Set(lead.contacts.contacts.map((c) => c.id));
  return draftedSlots(lead).flatMap(({ slot, d }) => {
    const shown = visible.has(d.contact.id);
    const { email, linkedinNote, linkedinFollowup } = d.channels;
    const channels: [string, string | null, string][] = [];
    if (email.subject !== "" || email.body !== "")
      channels.push(["email", email.subject, email.body]);
    if (linkedinNote !== "") channels.push(["linkedin_note", null, linkedinNote]);
    if (linkedinFollowup !== "") channels.push(["linkedin_followup", null, linkedinFollowup]);
    return channels.map(([channel, subject, body]): Cell[] => [
      d.id,
      slot.service.slug,
      slot.roleKind,
      shown ? d.contact.id : null,
      shown ? text(d.contact.name) : null,
      slot.state,
      channel,
      text(subject),
      text(body),
      d.model,
      d.createdAt,
      text(d.author.name),
      text(d.via),
    ]);
  });
}

function outdatedRows(lead: ExportLead): Cell[][] {
  return draftedSlots(lead).flatMap(({ slot, d }) =>
    slot.outdated.map((reason): Cell[] => [d.id, reason]),
  );
}

function noteRows(lead: ExportLead): Cell[][] {
  return lead.entries.map((e): Cell[] => [e.id, text(e.author.name), e.createdAt, text(e.text)]);
}

function attachmentRows(lead: ExportLead): Cell[][] {
  return lead.entries.flatMap((e) =>
    e.attachments.map((a): Cell[] => [e.id, text(a.filename), a.contentType, a.size, a.createdAt]),
  );
}

/** The contacts, drafts and notes sheets, one row per item. */
export function leadSheets(s: ExportSnapshot): Sheet[] {
  return [
    leadSheet(
      s,
      "Contacts",
      "Visible contacts, one row per URL; a contact without URLs has one row.",
      [
        col("contact_id", "The contact's id.", 38),
        col("contact_name", "The contact's name.", 24),
        col("title", "The contact's job title.", 24),
        col("role_kinds", "The contact's roles, joined with a comma.", 24),
        col("email", "The contact's email address.", 28),
        col("known_personally", "True when someone knows the contact personally.", 12),
        col("url", "A profile or page URL of the contact.", 44),
        col("url_kind", "linkedin, x, github, company_site or other.", 14),
        col("url_verified", "True when the URL was verified.", 12),
      ],
      contactRows,
    ),
    leadSheet(
      s,
      "Contact URL sources",
      "Why each contact URL is known, one row per badge.",
      [
        col("contact_id", "The contact's id.", 38),
        col("url", "The contact URL.", 44),
        col("source", "leader_signal, user or assistant.", 14),
        col("label", "The badge as the Lead page shows it.", 24),
        col("seen_at", "When the source last showed the URL, UTC.", 26),
      ],
      contactUrlSourceRows,
    ),
    leadSheet(
      s,
      "Drafts",
      "Current drafts, one row per written channel.",
      [
        col("draft_id", "The draft version's id.", 38),
        col("service_slug", "The service the draft pitches.", 18),
        col("role_kind", "The slot's role.", 14),
        col("addressee_id", "The contact the draft is for; empty when that contact is hidden.", 38),
        col("addressee_name", "The contact's name; empty when the contact is hidden.", 24),
        col("state", "current or outdated; Draft outdated reasons says why.", 10),
        col("channel", "email, linkedin_note or linkedin_followup.", 18),
        col("subject", "The email subject; empty for other channels.", 30),
        col("body", "The channel's text.", 60),
        col("model", "The model that wrote the draft.", 18),
        col("saved_at", "When the version was saved, UTC.", 26),
        col("saved_by", "Who saved it.", 20),
        col("saved_via", "Where it was saved from: web or a token's name.", 16),
      ],
      draftRows,
    ),
    leadSheet(
      s,
      "Draft outdated reasons",
      "Why each outdated draft is outdated, one row per reason.",
      [
        col("draft_id", "The draft version's id.", 38),
        col("reason", `Why the draft is outdated: ${OutdatedReasonSchema.options.join(", ")}.`, 22),
      ],
      outdatedRows,
    ),
    leadSheet(
      s,
      "Notes",
      "Notes written on the lead, one row each.",
      [
        col("note_id", "The note's id.", 38),
        col("author", "Who wrote it.", 20),
        col("written_at", "When it was written, UTC.", 26),
        col("text", "The note's text.", 60),
      ],
      noteRows,
    ),
    leadSheet(
      s,
      "Attachments",
      "Files attached to notes, listed by name.",
      [
        col("note_id", "The note the file is attached to.", 38),
        col("file_name", "The file's name.", 30),
        col("content_type", "The file's declared type.", 24),
        col("size_bytes", "The file's size in bytes.", 12),
        col("attached_at", "When the file was uploaded, UTC.", 26),
      ],
      attachmentRows,
    ),
  ];
}
