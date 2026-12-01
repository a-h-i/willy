import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { WorkerInfo } from "@willy/shared";
import { useEffect, useState } from "react";
import { guarded, unwrap } from "../api";
import { useClient } from "../client-context";
import { relativeTime } from "../format";

const TICK_MS = 5000;

function statusLine(w: WorkerInfo, now: number) {
  const seen = w.lastSeenAt ? `Last seen ${relativeTime(w.lastSeenAt, now)}` : "Never seen";
  return w.revokedAt ? `${seen} · Revoked ${w.revokedAt.slice(0, 10)}` : seen;
}

function BasePrompts({ prompts }: { prompts: WorkerInfo["prompts"] }) {
  if (prompts.length === 0) return <p className="muted">No base prompts reported</p>;
  return (
    <>
      <h4>{`Base prompts (${prompts.length})`}</h4>
      {prompts.map((p) => (
        <div key={`${p.task}:${p.version}`}>
          <p>{`${p.task} · ${p.version}`}</p>
          <pre>{p.template}</pre>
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
  const panelId = `worker-panel-${worker.id}`;
  return (
    <li className="worker-card">
      <div className="worker-card-bar">
        <button
          type="button"
          id={`worker-header-${worker.id}`}
          className="worker-card-header"
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          onClick={() => setOpen(!open)}
        >
          <strong>{worker.name}</strong>
          <span className="muted">{statusLine(worker, now)}</span>
        </button>
        {!worker.revokedAt &&
          (confirming ? (
            <span className="actions">
              <button
                type="button"
                className="danger"
                aria-label={`Confirm revoke ${worker.name}`}
                onClick={onRevoke}
              >
                Confirm revoke
              </button>
              <button
                type="button"
                aria-label={`Keep ${worker.name}`}
                onClick={() => onConfirming(false)}
              >
                Keep
              </button>
            </span>
          ) : (
            <button
              type="button"
              id={`worker-revoke-${worker.id}`}
              className="danger"
              aria-label={`Revoke ${worker.name}`}
              onClick={() => onConfirming(true)}
            >
              Revoke
            </button>
          ))}
      </div>
      {open && (
        <div id={panelId} className="worker-card-panel">
          <h4>Capabilities</h4>
          {worker.capabilities.length === 0 ? (
            <p className="muted">None reported</p>
          ) : (
            <ul>
              {worker.capabilities.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          )}
          <BasePrompts prompts={worker.prompts} />
        </div>
      )}
    </li>
  );
}

export function WorkersScreen() {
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

  const workers = useQuery({
    queryKey: ["workers"],
    refetchInterval: 2000,
    queryFn: async () => unwrap<WorkerInfo[]>(await client.workers.$get()),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["workers"] });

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

  return (
    <section>
      <h2>Workers</h2>
      {errors.map((msg) => (
        <p key={msg} className="error">
          {msg}
        </p>
      ))}
      {workers.isError && <p className="error">Could not load workers.</p>}
      {workers.data &&
        groups.map((g) => (
          <section key={g.title} aria-label={g.title}>
            <h3>{g.title}</h3>
            {g.items.length === 0 ? (
              <p className="muted">{g.empty}</p>
            ) : (
              <ul className="worker-list">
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
    </section>
  );
}
