import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { SourceView } from "@willy/shared";
import { useEffect, useRef, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { relativeTime } from "../../format";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Dialog } from "../../ui/dialog";
import { RowCard } from "../../ui/row-card";
import { ListWell, Section } from "../../ui/section";
import { Switch } from "../../ui/switch";
import { AddListSource } from "./add-list-source";
import { Blocklist } from "./blocklist";
import { hours, SourceForm } from "./source-form";

const QUEUED_MS = 60_000;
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

/** The sources list with its add dialog, then the domain blocklist. */
export function SourcesSection() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  // Source id -> the lastRun.startedAt seen and the time Run now was clicked.
  const [queued, setQueued] = useState<Record<string, { startedAt: string | null; at: number }>>(
    {},
  );
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const sources = useQuery({
    queryKey: ["sources"],
    refetchInterval: 5000,
    queryFn: async () => unwrap<SourceView[]>(await client.sources.$get()),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["sources"] });
  const wrapper = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<{ id: string; index: number } | null>(null);
  const focusNear = (index: number) => {
    const items = wrapper.current?.querySelectorAll<HTMLElement>("ul > li") ?? [];
    const row = items[Math.min(index, items.length - 1)];
    const target = row?.querySelector<HTMLElement>("button[aria-expanded]");
    (target ?? wrapper.current?.querySelector<HTMLElement>("ul"))?.focus();
  };
  useEffect(() => {
    const pending = pendingFocus.current;
    if (!pending || !sources.data || sources.data.some((row) => row.id === pending.id)) return;
    pendingFocus.current = null;
    focusNear(pending.index);
  });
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
      const at = Date.now();
      setNow(at);
      setQueued((cur) => ({ ...cur, [s.id]: { startedAt: s.lastRun?.startedAt ?? null, at } }));
    }, setActionError);

  const remove = (s: SourceView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.sources[":id"].$delete({ param: { id: s.id } });
      setConfirming(null);
      if (res.status === 409) return setActionError(`${s.name} is a built-in source.`);
      if (!res.ok) return setActionError(`Could not delete ${s.name}.`);
      if (editingId === s.id) setEditingId(null);
      const index = sources.data?.findIndex((row) => row.id === s.id) ?? -1;
      pendingFocus.current = { id: s.id, index };
      await refresh();
    }, setActionError);

  const isQueued = (s: SourceView) => {
    const entry = queued[s.id];
    return (
      entry !== undefined &&
      entry.startedAt === (s.lastRun?.startedAt ?? null) &&
      now - entry.at < QUEUED_MS
    );
  };

  return (
    <div ref={wrapper} className="flex flex-col gap-8">
      <Section
        title="Sources"
        action={
          <Dialog
            title="Add list source"
            open={adding}
            onOpenChange={setAdding}
            trigger={<Button variant="primary">Add source</Button>}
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
                `every ${hours(s.intervalMinutes)} h`,
                <LastRun key="last" run={s.lastRun} now={now} />,
              ]}
              chips={
                <span role="status" className="text-caption text-ink-muted">
                  {isQueued(s) ? "queued" : ""}
                </span>
              }
              open={editingId === s.id}
              onOpenChange={(open) => setEditingId(open ? s.id : null)}
              actions={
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
              }
            >
              <SourceForm source={s} onClose={() => setEditingId(null)} onSaved={refresh} />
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
      <Blocklist />
    </div>
  );
}
