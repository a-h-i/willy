import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LIVE, type SourceView } from "@willy/shared";
import { useEffect, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { relativeTime } from "../../format";
import { useLiveApply } from "../../live/apply";
import { rememberAsOf } from "../../live/as-of";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Dialog } from "../../ui/dialog";
import { RowCard } from "../../ui/row-card";
import { ListWell, Section } from "../../ui/section";
import { Switch } from "../../ui/switch";
import { type UnsavedReporter, useUnsavedForms } from "../../ui/unsaved";
import { useDeleteFocus } from "../../ui/use-delete-focus";
import { AddListSource } from "./add-list-source";
import { Blocklist } from "./blocklist";
import { ManualSourcePanel } from "./manual-source";
import { hours, SourceForm } from "./source-form";

const TICK_MS = 5000;

function LastRun({ run, now }: { run: SourceView["lastRun"]; now: number }) {
  if (!run) return <>never</>;
  const reasons = Object.entries(run.dropReasons)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([reason, count]) => `${reason} ×${count}`);
  return (
    <>
      {relativeTime(run.startedAt, now)}: found {run.found} / dropped {run.dropped}
      {reasons.length > 0 && ` (${reasons.join(", ")})`} / new {run.created} / merged {run.merged}
    </>
  );
}

function pendingText(run: SourceView["pendingRun"]) {
  if (!run) return "";
  return run.state === "queued" ? "Queued" : "Running";
}

/** The sources list with its add dialog, then the domain blocklist. */
export function SourcesSection({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter } = {}) {
  const client = useClient();
  const markUnsaved = useUnsavedForms(onUnsavedChange);
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const sources = useQuery({
    queryKey: ["sources"],
    queryFn: async () => {
      const res = await client.sources.$get();
      rememberAsOf(queryClient, ["sources"], res);
      return unwrap<SourceView[]>(res);
    },
  });
  useLiveApply([LIVE.sources]);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["sources"] });
  const { wrapper, deleted } = useDeleteFocus(sources.data);
  const deleting = sources.data?.find((s) => s.id === confirming);

  const toggle = (s: SourceView, enabled: boolean) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.sources[":id"].$put({ param: { id: s.id }, json: { enabled } });
      if (!res.ok) return setActionError(`Could not update ${s.name}.`);
      await refresh();
    }, setActionError);

  const runNow = (s: SourceView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.sources[":id"].run.$post({ param: { id: s.id } });
      if (!res.ok) return setActionError(`Could not queue ${s.name}.`);
      await refresh();
    }, setActionError);

  const remove = (s: SourceView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.sources[":id"].$delete({ param: { id: s.id } });
      setConfirming(null);
      if (res.status === 409) return setActionError(`${s.name} is a built-in source.`);
      if (!res.ok) return setActionError(`Could not delete ${s.name}.`);
      if (editingId === s.id) setEditingId(null);
      deleted(s.id);
      await refresh();
    }, setActionError);

  return (
    <div ref={wrapper} className="flex flex-col gap-8">
      <Section
        title="Sources"
        action={
          <Dialog
            title="Add list source"
            open={adding}
            onOpenChange={setAdding}
            trigger={<Button>Add source</Button>}
          >
            <AddListSource
              onCreated={async () => {
                await refresh();
                setAdding(false);
              }}
            />
          </Dialog>
        }
      >
        {actionError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            {actionError}
          </p>
        )}
        {sources.isError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            Could not load sources.
          </p>
        )}
        <ListWell label="Sources">
          {sources.data?.map((s) => (
            <RowCard
              key={s.id}
              name={s.name}
              facts={[
                s.kind,
                ...(s.kind === "manual" ? [] : [`every ${hours(s.intervalMinutes)} h`]),
                `weight ${s.weight}`,
                <LastRun key="last" run={s.lastRun} now={now} />,
              ]}
              chips={
                <span role="status" className="text-caption text-ink-muted">
                  {pendingText(s.pendingRun)}
                </span>
              }
              toggleLabel={s.kind === "manual" ? "Open" : undefined}
              open={editingId === s.id}
              onOpenChange={(open) => setEditingId(open ? s.id : null)}
              actions={
                s.kind === "manual" ? undefined : (
                  <>
                    <Switch
                      label="Enabled"
                      aria-label={`Enabled ${s.name}`}
                      checked={s.enabled}
                      onCheckedChange={(enabled) => toggle(s, enabled)}
                    />
                    <Button size="sm" aria-label={`Run ${s.name} now`} onClick={() => runNow(s)}>
                      Run now
                    </Button>
                    {s.kind === "list" && (
                      <Button
                        size="sm"
                        variant="danger"
                        aria-label={`Delete ${s.name}`}
                        onClick={() => setConfirming(s.id)}
                      >
                        Delete
                      </Button>
                    )}
                  </>
                )
              }
            >
              {s.kind === "manual" ? (
                <ManualSourcePanel
                  source={s}
                  onAdded={refresh}
                  onSaved={refresh}
                  onUnsavedChange={markUnsaved(s.id)}
                />
              ) : (
                <SourceForm
                  source={s}
                  onClose={() => setEditingId(null)}
                  onSaved={refresh}
                  onUnsavedChange={markUnsaved(s.id)}
                />
              )}
            </RowCard>
          ))}
        </ListWell>
      </Section>
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}`}
          description="This deletes the source."
          confirmLabel="Delete source"
          danger
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
          onConfirm={() => remove(deleting)}
        />
      )}
      <Blocklist onUnsavedChange={markUnsaved("blocklist")} />
    </div>
  );
}
