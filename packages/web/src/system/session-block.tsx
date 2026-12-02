import type { WorkerInfo } from "@willy/shared";
import { useId } from "react";
import { relativeTime } from "../format";
import { laneLabel, laneName } from "./lane-label";

type Session = WorkerInfo["sessions"][number];

function Lane({ lane }: { lane: Session["lanes"][number] }) {
  const nameId = useId();
  return (
    <li aria-labelledby={nameId} className="m-0 flex list-none flex-col gap-2 p-0">
      <p id={nameId} className="m-0 text-caption text-ink-muted">
        {laneName(lane.lane)}
      </p>
      {lane.capabilities.length === 0 ? (
        <p className="m-0 text-ink-muted">No capabilities</p>
      ) : (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
          {lane.capabilities.map((c) => (
            <li
              key={c}
              className="inline-flex h-6 items-center rounded-pill bg-sunken px-3 font-mono text-caption"
            >
              {c}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function BasePrompts({ prompts }: { prompts: Session["prompts"] }) {
  if (prompts.length === 0) return <p className="m-0 text-ink-muted">No base prompts reported</p>;
  return (
    <>
      <h6 className="m-0 text-caption text-ink-muted">{`Base prompts (${prompts.length})`}</h6>
      {prompts.map((p) => (
        <div key={p.task} className="flex flex-col gap-2">
          <p className="m-0 text-caption text-ink-muted">{`${p.task} · ${p.version}`}</p>
          <pre className="m-0 whitespace-pre-wrap break-words font-mono text-evidence">
            {p.template}
          </pre>
        </div>
      ))}
    </>
  );
}

/** One live session: its facts, lanes with their capabilities, and base prompts. */
export function SessionBlock({ session, now }: { session: Session; now: number }) {
  const facts = [
    `build ${session.buildVersion}`,
    `protocol v${session.protocolVersion}`,
    `started ${relativeTime(session.createdAt, now)}`,
    `heartbeat ${relativeTime(session.lastHeartbeatAt, now)}`,
    `${session.running} running`,
  ];
  const nameId = useId();
  return (
    <li
      aria-labelledby={nameId}
      className="m-0 flex list-none flex-col gap-2 rounded-md bg-raised p-4"
    >
      <h5 id={nameId} className="m-0 font-mono text-label">
        {session.instance}
      </h5>
      <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-caption text-ink-muted">
        {facts.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>
      {session.lanes.length > 0 && (
        <>
          <p className="m-0">{session.lanes.map((l) => laneLabel(l.lane, l.limit)).join(" · ")}</p>
          <ul className="m-0 flex list-none flex-col gap-2 p-0">
            {session.lanes.map((l) => (
              <Lane key={l.lane} lane={l} />
            ))}
          </ul>
        </>
      )}
      <BasePrompts prompts={session.prompts} />
    </li>
  );
}
