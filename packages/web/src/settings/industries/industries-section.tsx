import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AnchorInUseSchema, type IndustryAnchorView } from "@willy/shared";
import { useRef, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { RowCard } from "../../ui/row-card";
import { ListWell, Section } from "../../ui/section";
import { AnchorForm } from "./anchor-form";

interface Refusal {
  label: string;
  rules: { service: string; rule: string }[];
}

const companies = (n: number) => `${n} ${n === 1 ? "company" : "companies"}`;

/** The industry anchors: an add form, the live anchors with inline edit and Archive, and the archived ones. */
export function IndustriesSection({
  onUnsavedChange,
}: {
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const anchors = useQuery({
    queryKey: ["industries"],
    queryFn: async () => unwrap<IndustryAnchorView[]>(await client.industries.$get()),
  });
  const unsavedForms = useRef(new Set<string>());
  const markUnsaved = (form: string) => (unsaved: boolean) => {
    if (unsaved) unsavedForms.current.add(form);
    else unsavedForms.current.delete(form);
    onUnsavedChange?.(unsavedForms.current.size > 0);
  };
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["industries"] });
  const live = anchors.data?.filter((a) => a.archivedAt === null) ?? [];
  const archived = anchors.data?.filter((a) => a.archivedAt !== null) ?? [];
  const archiving = anchors.data?.find((a) => a.id === confirming);

  const archive = (a: IndustryAnchorView) =>
    guarded(async () => {
      setActionError(null);
      setRefusal(null);
      const res = await client.industries[":id"].archive.$post({ param: { id: a.id } });
      if (res.status === 409) {
        const body = AnchorInUseSchema.safeParse(await res.json());
        if (body.success) return setRefusal({ label: a.label, rules: body.data.rules });
      }
      if (!res.ok) return setActionError(`Could not archive ${a.label}.`);
      if (editingId === a.id) setEditingId(null);
      await refresh();
    }, setActionError);

  const unarchive = (a: IndustryAnchorView) =>
    guarded(async () => {
      setActionError(null);
      setRefusal(null);
      const res = await client.industries[":id"].unarchive.$post({ param: { id: a.id } });
      if (!res.ok) return setActionError(`Could not un-archive ${a.label}.`);
      await refresh();
    }, setActionError);

  const row = (a: IndustryAnchorView, action: "archive" | "unarchive") => (
    <RowCard
      key={a.id}
      name={a.label}
      facts={[
        a.description,
        <code key="key" className="font-mono">
          {a.key}
        </code>,
        companies(a.companies),
      ]}
      open={editingId === a.id}
      onOpenChange={(open) => setEditingId(open ? a.id : null)}
      actions={
        action === "archive" ? (
          <Button
            size="sm"
            variant="danger"
            aria-label={`Archive ${a.label}`}
            onClick={() => setConfirming(a.id)}
          >
            Archive
          </Button>
        ) : (
          <Button size="sm" aria-label={`Un-archive ${a.label}`} onClick={() => unarchive(a)}>
            Un-archive
          </Button>
        )
      }
    >
      <AnchorForm
        anchor={a}
        submitLabel="Save"
        onUnsavedChange={markUnsaved(a.id)}
        cancel={<Button onClick={() => setEditingId(null)}>Cancel</Button>}
        onSaved={async () => setEditingId(null)}
      />
    </RowCard>
  );

  return (
    <div className="flex flex-col gap-8">
      <Section
        title="Industries"
        caption="Companies are tagged with the industries closest in meaning to their keywords."
      >
        <AnchorForm
          submitLabel="Add industry"
          onUnsavedChange={markUnsaved("new")}
          onSaved={async () => {}}
        />
        {anchors.isError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            Could not load the industries.
          </p>
        )}
        {actionError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            {actionError}
          </p>
        )}
        {refusal && (
          <div role="alert" className="flex flex-col gap-1 text-caption text-danger-text">
            <p className="m-0">
              {refusal.label} is named by these service rules. Remove them first.
            </p>
            <ul className="m-0 pl-5">
              {refusal.rules.map((r) => (
                <li key={`${r.service}:${r.rule}`}>{`${r.service}: ${r.rule}`}</li>
              ))}
            </ul>
          </div>
        )}
        {anchors.data && live.length === 0 && (
          <p className="m-0 text-caption text-ink-muted">No industries yet.</p>
        )}
        {live.length > 0 && (
          <ListWell label="Industries">{live.map((a) => row(a, "archive"))}</ListWell>
        )}
      </Section>
      {archived.length > 0 && (
        <Section title="Archived" caption="Not matched to companies until un-archived.">
          <ListWell label="Archived industries">
            {archived.map((a) => row(a, "unarchive"))}
          </ListWell>
        </Section>
      )}
      {archiving && (
        <ConfirmDialog
          title={`Archive ${archiving.label}?`}
          description="Companies stop being tagged with it. You can un-archive it later."
          confirmLabel="Archive industry"
          danger
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
          onConfirm={() => archive(archiving)}
        />
      )}
    </div>
  );
}
