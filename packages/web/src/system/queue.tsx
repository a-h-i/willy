import { useQuery } from "@tanstack/react-query";
import type { QueueStage, QueueStages } from "@willy/shared";
import { ArrowRight } from "lucide-react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { Card } from "../ui/card";

const REFETCH_MS = 5000;

const STAGES = [
  { key: "ingest", name: "Ingest", groupBy: "source" },
  { key: "enrich", name: "Enrich", groupBy: "signal" },
  { key: "fit", name: "Fit", groupBy: "service" },
] as const;

/** "under a minute", "6 min", "20 h", "3 d". */
function waitText(since: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} d`;
}

function totals({ waiting, running }: QueueStage) {
  return running > 0 ? `${waiting} waiting · ${running} running` : `${waiting} waiting`;
}

function Arrow() {
  return (
    <div className="flex h-8 items-center justify-center rotate-90 text-line-strong min-[1101px]:h-auto min-[1101px]:rotate-0">
      <ArrowRight aria-hidden size={24} strokeWidth={2} />
    </div>
  );
}

function StageCard({
  id,
  name,
  groupBy,
  stage,
}: {
  id: string;
  name: string;
  groupBy: string;
  stage: QueueStage;
}) {
  const idle = stage.waiting + stage.running === 0;
  return (
    <Card aria-labelledby={id} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-2">
        <h3 id={id} className="m-0 text-heading">
          {name}
        </h3>
        <span className="text-caption text-ink-muted">
          {idle ? "Nothing queued" : totals(stage)}
        </span>
      </div>
      {!idle && (
        <table aria-labelledby={id} className="w-full border-collapse text-body">
          <thead>
            <tr className="text-caption text-ink-muted">
              <th scope="col" className="pb-2 text-left font-medium">
                {groupBy}
              </th>
              <th scope="col" className="w-16 pb-2 pl-3 text-right font-medium">
                waiting
              </th>
              <th scope="col" className="w-16 pb-2 pl-3 text-right font-medium">
                running
              </th>
            </tr>
          </thead>
          <tbody>
            {stage.groups.map((g) => (
              <tr key={g.key} className="border-t border-line first:border-t-0">
                <th
                  scope="row"
                  title={g.label}
                  className="max-w-0 truncate py-2 text-left font-medium"
                >
                  {g.label}
                </th>
                <td className="py-2 pl-3 text-right font-mono text-evidence">{g.waiting}</td>
                <td
                  className={`py-2 pl-3 text-right font-mono text-evidence ${g.running === 0 ? "text-ink-muted" : ""}`}
                >
                  {g.running}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {stage.oldestWaitingSince && (
        <span className="text-caption text-ink-muted">
          {`oldest waits ${waitText(stage.oldestWaitingSince)}`}
        </span>
      )}
    </Card>
  );
}

/** The jobs waiting and running at each pipeline stage, and the leads waiting for review. */
export function Queue() {
  const client = useClient();
  const queue = useQuery({
    queryKey: ["pipelines", "queue"],
    refetchInterval: REFETCH_MS,
    queryFn: async () => unwrap<QueueStages>(await client.pipelines.queue.$get()),
  });
  const data = queue.data;
  return (
    <section aria-labelledby="queue-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="queue-title" className="m-0 text-title">
          Queue
        </h2>
        <span className="text-caption text-ink-muted">
          ingest → enrich → fit → ready · jobs waiting and running
        </span>
      </div>
      {queue.isError && <p className="m-0 text-danger-text">Could not load the queue.</p>}
      {data && (
        <div className="grid grid-cols-1 items-stretch min-[1101px]:grid-cols-[minmax(0,1fr)_--spacing(10)_minmax(0,1fr)_--spacing(10)_minmax(0,1fr)_--spacing(10)_minmax(--spacing(30),auto)]">
          {STAGES.map(({ key, name, groupBy }) => (
            <StageFragment
              key={key}
              id={`queue-${key}`}
              name={name}
              groupBy={groupBy}
              stage={data.stages[key]}
            />
          ))}
          <div className="flex flex-col gap-1 self-start rounded-lg border border-line-strong p-4 min-[1101px]:self-center">
            <span className="text-caption text-ink-muted">Ready</span>
            <span className="text-title text-accent">{data.ready}</span>
            <span className="text-caption text-ink-muted">leads to review</span>
          </div>
        </div>
      )}
    </section>
  );
}

function StageFragment(props: { id: string; name: string; groupBy: string; stage: QueueStage }) {
  return (
    <>
      <StageCard {...props} />
      <Arrow />
    </>
  );
}
