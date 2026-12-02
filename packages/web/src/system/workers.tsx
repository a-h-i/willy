import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { WorkerInfo } from "@willy/shared";
import { ChevronDown, Truck } from "lucide-react";
import { useEffect, useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { relativeTime } from "../format";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { useWorkers, WORKERS_KEY } from "./use-workers";

const TICK_MS = 5000;

function statusLine(w: WorkerInfo, now: number) {
  const seen = w.lastSeenAt ? `Last seen ${relativeTime(w.lastSeenAt, now)}` : "Never seen";
  return w.revokedAt ? `${seen} · Revoked ${w.revokedAt.slice(0, 10)}` : seen;
}

type Prompt = WorkerInfo["sessions"][number]["prompts"][number];

/** The capabilities and base prompts of every session, each once, in first-seen order. */
function declared(worker: WorkerInfo) {
  const capabilities = [...new Set(worker.sessions.flatMap((s) => s.capabilities))];
  const prompts = new Map<string, Prompt>();
  for (const p of worker.sessions.flatMap((s) => s.prompts)) {
    const key = `${p.task}:${p.version}`;
    if (!prompts.has(key)) prompts.set(key, p);
  }
  return { capabilities, prompts: [...prompts.values()] };
}

function BasePrompts({ prompts }: { prompts: Prompt[] }) {
  if (prompts.length === 0) return <p className="m-0 text-ink-muted">No base prompts reported</p>;
  return (
    <>
      <h4 className="m-0 text-caption text-ink-muted">{`Base prompts (${prompts.length})`}</h4>
      {prompts.map((p) => (
        <div key={`${p.task}:${p.version}`} className="flex flex-col gap-2">
          <p className="m-0 text-caption text-ink-muted">{`${p.task} · ${p.version}`}</p>
          <pre className="m-0 whitespace-pre-wrap break-words font-mono text-evidence">
            {p.template}
          </pre>
        </div>
      ))}
    </>
  );
}

function WorkerCard({
  worker,
  now,
  confirming,
  onConfirming,
  onRevoke,
}: {
  worker: WorkerInfo;
  now: number;
  confirming: boolean;
  onConfirming: (confirming: boolean) => void;
  onRevoke: () => void;
}) {
  const [open, setOpen] = useState(false);
  const { capabilities, prompts } = declared(worker);
  const panelId = `worker-panel-${worker.id}`;
  return (
    <li
      className={`m-0 list-none overflow-hidden rounded-lg bg-raised shadow-raised ${open ? "col-span-full" : ""}`}
    >
      <div className="flex flex-col gap-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            id={`worker-header-${worker.id}`}
            className="flex min-w-0 cursor-pointer flex-wrap items-baseline gap-x-3 gap-y-2 rounded-sm border-0 bg-transparent p-0 text-left font-sans text-ink"
            aria-expanded={open}
            aria-controls={open ? panelId : undefined}
            onClick={() => setOpen(!open)}
          >
            <ChevronDown
              aria-hidden
              size={16}
              className={`self-center transition-transform duration-160 ease-out ${open ? "rotate-180" : ""}`}
            />
            <strong className="text-heading">{worker.name}</strong>
            <span className="text-caption text-ink-muted">{statusLine(worker, now)}</span>
          </button>
          {!worker.revokedAt &&
            (confirming ? (
              <span className="flex gap-2">
                <Button
                  variant="danger"
                  size="sm"
                  aria-label={`Confirm revoke ${worker.name}`}
                  onClick={onRevoke}
                >
                  Confirm revoke
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label={`Keep ${worker.name}`}
                  onClick={() => onConfirming(false)}
                >
                  Keep
                </Button>
              </span>
            ) : (
              <Button
                variant="danger"
                size="sm"
                id={`worker-revoke-${worker.id}`}
                aria-label={`Revoke ${worker.name}`}
                onClick={() => onConfirming(true)}
              >
                Revoke
              </Button>
            ))}
        </div>
      </div>
      {open && (
        <div id={panelId} className="flex flex-col gap-2 bg-sunken px-6 pt-4 pb-6">
          <h4 className="m-0 text-caption text-ink-muted">Capabilities</h4>
          {capabilities.length === 0 ? (
            <p className="m-0 text-ink-muted">None reported</p>
          ) : (
            <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
              {capabilities.map((c) => (
                <li
                  key={c}
                  className="inline-flex h-6 items-center rounded-pill bg-raised px-3 font-mono text-caption"
                >
                  {c}
                </li>
              ))}
            </ul>
          )}
          <BasePrompts prompts={prompts} />
        </div>
      )}
    </li>
  );
}

/** The workers that pull jobs, active ones first. */
export function Workers() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [errors, setErrors] = useState<string[]>([]);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [refocus, setRefocus] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!refocus) return;
    document.getElementById(refocus)?.focus();
    setRefocus(null);
  }, [refocus]);

  const workers = useWorkers({ refetchInterval: 2000 });
  const refresh = () => queryClient.invalidateQueries({ queryKey: WORKERS_KEY });

  const revoke = (id: string) =>
    guarded(
      async () => {
        setErrors([]);
        setConfirming(null);
        setRefocus(`worker-header-${id}`);
        const res = await client.workers[":id"].revoke.$post({ param: { id } });
        if (!res.ok) return setErrors(["Could not revoke the worker."]);
        await refresh();
      },
      (msg) => setErrors([msg]),
    );

  const list = workers.data ?? [];
  const groups = [
    { title: "Active", empty: "No active workers", items: list.filter((w) => w.active) },
    {
      title: "Inactive",
      empty: "No inactive workers",
      items: list.filter((w) => !w.active),
    },
  ];

  const sections = (
    <>
      {groups.map((g) => (
        <section key={g.title} aria-label={g.title} className="flex flex-col gap-4">
          <h3 className="m-0 text-label text-ink-muted">{g.title}</h3>
          {g.items.length === 0 ? (
            <p className="m-0 text-ink-muted">{g.empty}</p>
          ) : (
            <ul className="m-0 grid list-none items-start gap-6 p-0 [grid-template-columns:repeat(auto-fit,minmax(min(320px,100%),1fr))]">
              {g.items.map((w) => (
                <WorkerCard
                  key={w.id}
                  worker={w}
                  now={now}
                  confirming={confirming === w.id}
                  onConfirming={(on) => {
                    setConfirming(on ? w.id : null);
                    if (!on) setRefocus(`worker-revoke-${w.id}`);
                  }}
                  onRevoke={() => revoke(w.id)}
                />
              ))}
            </ul>
          )}
        </section>
      ))}
    </>
  );

  return (
    <section aria-labelledby="workers-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="workers-title" className="m-0 text-title">
          Workers
        </h2>
        {workers.data && list.length > 0 && (
          <span className="text-caption text-ink-muted">
            {`${groups[0]?.items.length} active · ${groups[1]?.items.length} inactive`}
          </span>
        )}
      </div>
      {errors.map((msg) => (
        <p key={msg} className="m-0 text-danger-text">
          {msg}
        </p>
      ))}
      {workers.isError && <p className="m-0 text-danger-text">Could not load workers.</p>}
      {workers.data && list.length === 0 && (
        <Card>
          <EmptyState
            icon={Truck}
            title="No one's on the road."
            hint={
              <>
                Start a worker with <code className="font-mono">bun run worker</code>.
              </>
            }
            action={
              <Link
                to="/settings"
                search={{ section: "workers" }}
                className="text-label text-ink underline"
              >
                Create a worker token
              </Link>
            }
          />
        </Card>
      )}
      {workers.data && list.length > 0 && sections}
    </section>
  );
}
