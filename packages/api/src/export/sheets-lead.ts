import {
  formatCount,
  type LeadFit,
  OutdatedReasonSchema,
  PROVIDER_LABELS,
  type Region,
  SIGNAL_LABELS,
  type Signal,
  signalKey,
} from "@willy/shared";
import { col, leadSheet } from "./lead-sheet";
import type { ExportLead, ExportSnapshot } from "./read";
import { signalFields, signalSummary } from "./signal-cells";
import { type Cell, cellText, type Sheet } from "./workbook";

const text = (s: string | null | undefined): Cell =>
  s === null || s === undefined ? null : cellText(s);

const signalsOf = (lead: ExportLead): Signal[] =>
  lead.detail.company.signals.flatMap((g) => g.signals);

type FactSignal = Extract<Signal, { type: "team_size" | "headquarters" | "founded" | "leader" }>;

const providerOf = (signal: FactSignal) => PROVIDER_LABELS[signal.value.provider];

interface FactRow {
  fact: string;
  value: Cell;
  signal: FactSignal | null;
}

const countryNames = new Intl.DisplayNames(["en"], { type: "region" });

const REGION_WORDS: Record<Region, string> = {
  europe: "Europe",
  us_canada: "US and Canada",
  remote: "Remote",
  other: "Other",
};

const newest = (list: FactSignal[]) =>
  list.reduce<FactSignal | null>(
    (best, s) => (!best || s.observedAt > best.observedAt ? s : best),
    null,
  );

/** The facts the Lead page shows, each with the unflagged signal its value came from, then every unflagged leader. */
function factRows(lead: ExportLead): FactRow[] {
  const unflagged = signalsOf(lead).filter((s) => !lead.flagged.has(signalKey(s)));
  const from = (type: string, match: (s: FactSignal) => boolean) =>
    newest(unflagged.filter((s): s is FactSignal => s.type === type && match(s as FactSignal)));
  const { teamSize, hqCountry, foundedYear, region, isHiring } = lead.detail.facts;
  const rows: FactRow[] = [];
  if (teamSize !== undefined) {
    const signal = from("team_size", (s) => s.type === "team_size" && s.value.count === teamSize);
    rows.push({
      fact: "team_size",
      value: `${formatCount(teamSize)} people`,
      signal,
    });
  }
  if (hqCountry !== undefined) {
    const signal = from(
      "headquarters",
      (s) => s.type === "headquarters" && s.value.country === hqCountry,
    );
    rows.push({ fact: "headquarters", value: countryNames.of(hqCountry) ?? hqCountry, signal });
  }
  if (foundedYear !== undefined) {
    const signal = from("founded", (s) => s.type === "founded" && s.value.year === foundedYear);
    rows.push({ fact: "founded", value: String(foundedYear), signal });
  }
  for (const s of unflagged)
    if (s.type === "leader")
      rows.push({ fact: "leader", value: signalSummary(s), signal: s as FactSignal });
  if (region !== undefined)
    rows.push({ fact: "region", value: REGION_WORDS[region], signal: null });
  if (isHiring !== undefined) rows.push({ fact: "is_hiring", value: isHiring, signal: null });
  return rows;
}

const FACT_LABELS: Record<string, string> = {
  team_size: "Size",
  headquarters: "Headquarters",
  founded: "Founded",
  leader: "Leader",
  region: "Region",
  is_hiring: "Hiring",
};

function factsRows(lead: ExportLead): Cell[][] {
  return factRows(lead).map(({ fact, value, signal }): Cell[] => [
    fact,
    FACT_LABELS[fact] ?? fact,
    typeof value === "string" ? text(value) : value,
    signal ? providerOf(signal) : "willy",
    signal ? signalKey(signal) : null,
    signal?.observedAt ?? null,
    signal ? text(signal.evidence ?? "") : null,
  ]);
}

function factSourceRows(lead: ExportLead): Cell[][] {
  return factRows(lead).flatMap(({ fact, signal }) =>
    signal ? signal.value.sources.map((url): Cell[] => [fact, signalKey(signal), text(url)]) : [],
  );
}

function citedKeys(fits: LeadFit[]): Set<string> {
  const keys = new Set<string>();
  for (const { latest } of fits) {
    const parts = [...latest.rationale, ...latest.disqualifiers];
    for (const part of parts) {
      for (const c of part.citations) if (c.source === "signal") keys.add(c.key);
    }
  }
  return keys;
}

function signalRows(lead: ExportLead): Cell[][] {
  const cited = citedKeys(lead.detail.fits);
  return signalsOf(lead).map((signal): Cell[] => {
    const key = signalKey(signal);
    const tender = signal.type === "tender" ? signal.value : undefined;
    return [
      key,
      signal.type,
      SIGNAL_LABELS[signal.type],
      text(signalSummary(signal)),
      signal.strength,
      signal.step,
      text(signal.url),
      signal.observedAt,
      text(signal.evidence ?? ""),
      lead.flagged.has(key),
      cited.has(key),
      tender?.valueAmount ?? null,
      tender?.currency ?? null,
      tender?.deadline ?? null,
    ];
  });
}

function signalFieldRows(lead: ExportLead): Cell[][] {
  return signalsOf(lead).flatMap((signal) => {
    const key = signalKey(signal);
    return signalFields(signal).map((f): Cell[] => [
      key,
      signal.step,
      signal.type,
      f.field,
      f.item_no,
      typeof f.value === "string" ? text(f.value) : f.value,
    ]);
  });
}

function contactRows(lead: ExportLead): Cell[][] {
  return lead.contacts.contacts.flatMap((c) => {
    const base: Cell[] = [
      c.id,
      text(c.name),
      text(c.title),
      c.roleKinds.join(", "),
      text(c.email),
      c.knownPersonally,
      c.proposedFor.length > 0,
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

function proposedRows(lead: ExportLead): Cell[][] {
  return lead.contacts.contacts.flatMap((c) =>
    c.proposedFor.map((p): Cell[] => [c.id, text(c.name), p.roleKind, p.serviceSlug]),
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
      d.fit?.id ?? null,
      d.fit?.score ?? null,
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

/** The facts, signals, contacts, drafts and notes sheets, one row per item. */
export function leadSheets(s: ExportSnapshot): Sheet[] {
  return [
    leadSheet(
      s,
      "Facts",
      "The Lead page's facts: the largest team size, the headquarters and the earliest founded year from unflagged signals or else the sources, every unflagged leader, and the region and hiring facts the sources give.",
      [
        col(
          "fact",
          "The kind of fact: team_size, headquarters, founded, leader, region or is_hiring.",
        ),
        col("label", "The fact as the Lead page names it.", 18),
        col("value", "The fact's value as display text.", 30),
        col("provider", "Who found the fact's signal; willy when no signal holds the value.", 24),
        col("signal_key", "The signal's key; empty when no signal holds the value.", 30),
        col("observed_at", "When the signal was last observed, UTC.", 26),
        col("evidence", "The text the signal was found in.", 40),
      ],
      factsRows,
    ),
    leadSheet(
      s,
      "Fact sources",
      "The source URLs of each fact and leader signal in Facts.",
      [
        col("fact", "The kind of fact."),
        col("signal_key", "The signal's key.", 30),
        col("url", "A page the fact came from.", 50),
      ],
      factSourceRows,
    ),
    leadSheet(
      s,
      "Signals",
      "Every signal found on the company, one row each.",
      [
        col("signal_key", "The signal's stable key; two steps can find the same key.", 30),
        col("type", "The signal type.", 16),
        col("label", "The type as the Lead page names it.", 18),
        col("value", "The value as display text; lists are in Signal fields.", 40),
        col("strength", "strong, medium or weak.", 10),
        col("step", "The enrichment step that found it.", 12),
        col("url", "Where it was found.", 40),
        col("observed_at", "When it was last observed, UTC.", 26),
        col("evidence", "The text it was found in.", 40),
        col("flagged", "True when a user flagged the signal.", 10),
        col("cited", "True when a current fit cites the signal.", 10),
        col("amount", "A tender's value; empty for other types.", 12),
        col("currency", "A tender's currency.", 10),
        col("deadline", "A tender's deadline, UTC.", 26),
      ],
      signalRows,
    ),
    leadSheet(
      s,
      "Signal fields",
      "Each field of each signal's value, one row per field and per list item.",
      [
        col("signal_key", "The signal's key.", 30),
        col(
          "step",
          "The step that found the signal; with signal_key it names one Signals row.",
          12,
        ),
        col("type", "The signal type.", 16),
        col("field", "The value's field; nested fields read parent.child.", 20),
        col("item_no", "The 1-based position in a list field; empty for a single value.", 10),
        col("value", "The field's value.", 40),
      ],
      signalFieldRows,
    ),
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
        col(
          "proposed_addressee",
          "True when proposed for at least one slot; Proposed addressees names which.",
          12,
        ),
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
      "Proposed addressees",
      "The slots each contact is proposed for.",
      [
        col("contact_id", "The contact's id.", 38),
        col("contact_name", "The contact's name.", 24),
        col("role_kind", "The slot's role.", 14),
        col("service_slug", "The slot's service.", 18),
      ],
      proposedRows,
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
        col("fit_id", "The fit the draft was written from.", 38),
        col("fit_score", "That fit's score.", 10),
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
