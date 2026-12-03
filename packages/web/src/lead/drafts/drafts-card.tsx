import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DraftView, OutdatedReason, SlotView } from "@willy/shared";
import { ChevronLeft, ChevronRight, Mail, UsersRound } from "lucide-react";
import { useEffect, useState } from "react";
import { useClient } from "../../client-context";
import { shortDate } from "../../format";
import { Button } from "../../ui/button";
import { EmptyState } from "../../ui/empty-state";
import { FolderCard } from "../../ui/folder-card";
import { Tabs } from "../../ui/tabs";
import { contactsQuery } from "../contacts/contacts-query";
import { DraftForm } from "./draft-form";
import { SlotPicker, slotKey } from "./slot-picker";
import { slotsQuery, useDraftVersions } from "./use-draft-versions";

const REASONS: Record<OutdatedReason, string> = {
  newer_fit: "A newer fit exists.",
  fit_arrived: "A fit has arrived since.",
  who_we_are_changed: "Who we are has changed.",
  profile_changed: "A matching profile has changed.",
  profile_removed: "A matching profile was removed.",
  profile_linked: "A profile now matches this lead.",
  contact_changed: "The contact has changed.",
  contact_hidden: "The contact is hidden.",
};

const COPIED_MS = 2000;

function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <span className="inline-flex items-center gap-2">
      <Button
        size="sm"
        variant="pill"
        disabled={text === ""}
        onClick={async () => {
          await navigator.clipboard.writeText(text);
          setCopied(true);
        }}
      >
        {label}
      </Button>
      <span role="status" className="min-w-14 text-caption text-ink-muted">
        {copied ? "Copied" : ""}
      </span>
    </span>
  );
}

function ChannelText({
  text,
  label,
  copy = "Copy",
}: {
  text: string;
  label?: string;
  copy?: string;
}) {
  return (
    <div className="flex flex-col gap-2">
      {label && <span className="text-label text-ink">{label}</span>}
      {text === "" ? (
        <p className="m-0 text-ink-muted">Nothing written for this channel.</p>
      ) : (
        <p className="m-0 whitespace-pre-wrap break-words">{text}</p>
      )}
      <span className="text-caption text-ink-muted">{text.length} characters</span>
      <div>
        <CopyButton text={text} label={copy} />
      </div>
    </div>
  );
}

function Channels({ draft }: { draft: DraftView }) {
  const { email, linkedinNote, linkedinFollowup } = draft.channels;
  const items = [
    {
      value: "email",
      label: "Email",
      content: (
        <div className="flex flex-col gap-4">
          <ChannelText label="Subject" text={email.subject} copy="Copy subject" />
          <ChannelText label="Body" text={email.body} copy="Copy body" />
        </div>
      ),
    },
    {
      value: "linkedin-note",
      label: "LinkedIn note",
      content: <ChannelText text={linkedinNote} />,
    },
    {
      value: "linkedin-followup",
      label: "LinkedIn follow-up",
      content: <ChannelText text={linkedinFollowup} />,
    },
  ];
  return <Tabs label="Channel" items={items} />;
}

function Stepper({
  position,
  total,
  atOldest,
  atNewest,
  onOlder,
  onNewer,
}: {
  position: number;
  total: number;
  atOldest: boolean;
  atNewest: boolean;
  onOlder: () => void;
  onNewer: () => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <Button size="sm" variant="pill" disabled={atOldest} onClick={onOlder}>
        <ChevronLeft aria-hidden size={16} strokeWidth={1.75} />
        Older
      </Button>
      <span role="status" className="font-mono text-caption">
        version {position} of {total}
      </span>
      <Button size="sm" variant="pill" disabled={atNewest} onClick={onNewer}>
        Newer
        <ChevronRight aria-hidden size={16} strokeWidth={1.75} />
      </Button>
    </div>
  );
}

function SlotPanel({
  companyId,
  domain,
  slot,
  people,
  onShowFit,
  onUnsavedChange,
  onEditing,
}: {
  companyId: string;
  domain: string;
  slot: SlotView;
  people: { id: string; name: string }[];
  onShowFit: (slug: string) => void;
  onUnsavedChange: (unsaved: boolean) => void;
  onEditing: (editing: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [index, setIndex] = useState(0);
  const [editing, setEditing] = useState(false);
  const versions = useDraftVersions(companyId, slot.service.slug, slot.roleKind, slot.versions > 1);
  const current = slot.current;

  useEffect(() => () => onEditing(false), [onEditing]);

  const items = versions.items.length > 0 ? versions.items : current ? [current] : [];
  const shown = items[index] ?? current;
  const nextLoaded = index + 1 < items.length;

  const setEditingBoth = (on: boolean) => {
    setEditing(on);
    onEditing(on);
  };
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["lead", companyId, "drafts"] });

  const older = () => {
    if (!nextLoaded) return;
    setIndex(index + 1);
    if (index + 2 >= items.length && versions.hasMore && !versions.fetching) versions.fetchMore();
  };

  const agentLine = `Draft for ${domain}, ${slot.roleKind}, ${slot.service.name}, with willy`;
  const contactId = current?.contact.id ?? slot.addressee?.id ?? people[0]?.id ?? "";

  if (editing) {
    return (
      <DraftForm
        companyId={companyId}
        serviceSlug={slot.service.slug}
        roleKind={slot.roleKind}
        from={current ?? undefined}
        contactId={contactId}
        people={people}
        onUnsavedChange={onUnsavedChange}
        onSaved={async () => {
          await refresh();
          setIndex(0);
          setEditingBoth(false);
        }}
        cancel={<Button onClick={() => setEditingBoth(false)}>Cancel</Button>}
      />
    );
  }

  if (!current || !shown) {
    return (
      <div className="flex flex-col gap-3">
        <p className="m-0 text-ink-muted">Nothing written yet.</p>
        <div className="flex flex-col gap-1">
          <span className="text-caption text-ink-muted">For an agent</span>
          <code className="break-words font-mono text-caption">{agentLine}</code>
          <div>
            <CopyButton text={agentLine} label="Copy line" />
          </div>
        </div>
        <div>
          <Button
            size="sm"
            variant="primary"
            disabled={people.length === 0}
            onClick={() => setEditingBoth(true)}
          >
            Write
          </Button>
        </div>
      </div>
    );
  }

  const newest = index === 0;
  return (
    <div className="flex flex-col gap-3">
      <Stepper
        position={slot.versions - index}
        total={slot.versions}
        atOldest={!nextLoaded}
        atNewest={newest}
        onOlder={older}
        onNewer={() => setIndex(index - 1)}
      />
      <p className="m-0 text-caption text-ink-muted">
        <span>
          {shown.author.name} via {shown.via}
        </span>
        <span> · to {shown.contact.name}</span>
      </p>
      <p className="m-0 text-caption text-ink-muted">
        {shown.fit ? (
          <button
            type="button"
            onClick={() => onShowFit(slot.service.slug)}
            className="cursor-pointer border-0 bg-transparent p-0 font-sans text-caption text-ink-muted underline hover:text-ink"
          >
            written against fit {shown.fit.score} · {shortDate(shown.fit.at)}
          </button>
        ) : (
          "written without a fit"
        )}
      </p>
      {newest && slot.outdated.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption text-danger-text">
          {slot.outdated.map((r) => (
            <li key={r}>{REASONS[r]}</li>
          ))}
        </ul>
      )}
      <Channels draft={shown} />
      <div>
        <Button size="sm" variant="pill" onClick={() => setEditingBoth(true)}>
          Edit
        </Button>
      </div>
    </div>
  );
}

/** The lead's draft slots: pick one, read and copy its versions, write or edit it. */
export function DraftsCard({
  companyId,
  domain,
  onShowFit,
  onUnsavedChange,
}: {
  companyId: string;
  domain: string;
  onShowFit: (slug: string) => void;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const slots = useQuery(slotsQuery(client, companyId));
  const contacts = useQuery(contactsQuery(client, companyId));
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  const view = slots.data;
  const all = view ? [...view.suggested, ...view.noLongerSuggested] : [];
  const slot = all.find((s) => slotKey(s) === selected) ?? all[0];
  const people = (contacts.data?.contacts ?? []).map((c) => ({ id: c.id, name: c.name }));

  const body = () => {
    if (slots.isError && !view)
      return <p className="m-0 text-danger-text">Could not load drafts.</p>;
    if (!view) return <p className="m-0 text-ink-muted">Loading drafts…</p>;
    if (!slot) {
      return contacts.data && contacts.data.contacts.length === 0 ? (
        <EmptyState
          icon={UsersRound}
          title="No contacts yet"
          hint="Drafts arrive once contacts are found, or add one."
        />
      ) : (
        <EmptyState
          icon={Mail}
          title="No service has a fit yet"
          hint="Drafts arrive once a service fits this lead."
        />
      );
    }
    return (
      <>
        <SlotPicker
          suggested={view.suggested}
          noLonger={view.noLongerSuggested}
          selected={slotKey(slot)}
          disabled={editing}
          onSelect={setSelected}
        />
        <SlotPanel
          key={`${slotKey(slot)}:${slot.current?.id ?? ""}`}
          companyId={companyId}
          domain={domain}
          slot={slot}
          people={people}
          onShowFit={onShowFit}
          onUnsavedChange={(u) => onUnsavedChange?.(u)}
          onEditing={setEditing}
        />
      </>
    );
  };

  return (
    <FolderCard tab="Drafts" stacked>
      <div className="flex flex-col gap-4">{body()}</div>
    </FolderCard>
  );
}
