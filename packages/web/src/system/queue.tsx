import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LIVE, type QueueStage, type QueueStages } from "@willy/shared";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { entryTime } from "../format";
import { useLiveApply } from "../live/apply";
import { rememberAsOf } from "../live/as-of";
import { Card } from "../ui/card";

const STAGES = [
  { key: "ingest", name: "Ingest" },
  { key: "enrich", name: "Enrich" },
  { key: "fit", name: "Fit" },
] as const;

/** "under a minute", "6 min", "20 h", "3 d". */
function waitText(since: string) {
  const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 60_000));
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} h`;
  return `${Math.floor(minutes / 1440)} d`;
}

const companies = (n: number) => `${n} ${n === 1 ? "company" : "companies"}`;

function StageRows({ name, stage }: { name: string; stage: QueueStage }) {
  const idle = stage.waiting + stage.running === 0;
  return (
    <tbody className="border-t border-line-strong first:border-t-0">
      <tr>
        <th scope="rowgroup" colSpan={3} className="px-3 pb-2 pt-3 text-left font-semibold">
          {name}
        </th>
        <td className="px-3 pb-2 pt-3 text-right font-mono text-evidence text-ink-muted">
          {stage.oldestWaitingSince ? waitText(stage.oldestWaitingSince) : ""}
        </td>
      </tr>
      {idle && (
        <tr className="border-t border-line">
          <td colSpan={4} className="px-3 py-2 text-ink-muted">
            Nothing queued
          </td>
        </tr>
      )}
      {stage.groups.map((g) => (
        <tr key={g.key} className="border-t border-line">
          <th
            scope="row"
            title={g.label}
            className="max-w-0 truncate px-3 py-2 text-left font-medium"
          >
            {g.label}
          </th>
          <td className="w-20 px-3 py-2 text-right font-mono text-evidence">{g.waiting}</td>
          <td
            className={`w-20 px-3 py-2 text-right font-mono text-evidence ${g.running === 0 ? "text-ink-muted" : ""}`}
          >
            {g.running}
          </td>
          <td />
        </tr>
      ))}
    </tbody>
  );
}

/** The jobs waiting and running at each pipeline stage, and the leads waiting for review. */
export function Queue() {
  const client = useClient();
  const queryClient = useQueryClient();
  useLiveApply([LIVE.queue, LIVE.pipelines]);
  const queue = useQuery({
    queryKey: ["pipelines", "queue"],
    queryFn: async () => {
      const res = await client.pipelines.queue.$get();
      rememberAsOf(queryClient, ["pipelines", "queue"], res);
      return unwrap<QueueStages>(res);
    },
  });
  const data = queue.data;
  return (
    <section aria-labelledby="queue-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="queue-title" className="m-0 text-title">
          Queue
        </h2>
        {data && (
          <span className="text-caption text-ink-muted">{`${data.ready} leads ready to review`}</span>
        )}
      </div>
      {queue.isError && <p className="m-0 text-danger-text">Could not load the queue.</p>}
      {data && (
        <Card className="overflow-x-auto">
          <table
            aria-labelledby="queue-title"
            className="w-full min-w-96 border-collapse text-body"
          >
            <thead>
              <tr className="text-caption text-ink-muted">
                <th scope="col" className="px-3 pb-2 text-left font-medium">
                  by source, signal or service
                </th>
                <th scope="col" className="w-20 px-3 pb-2 text-right font-medium">
                  waiting
                </th>
                <th scope="col" className="w-20 px-3 pb-2 text-right font-medium">
                  running
                </th>
                <th scope="col" className="w-20 px-3 pb-2 text-right font-medium">
                  oldest
                </th>
              </tr>
            </thead>
            {STAGES.map(({ key, name }) => (
              <StageRows key={key} name={name} stage={data.stages[key]} />
            ))}
          </table>
        </Card>
      )}
      {data && (
        <p className="m-0 text-caption text-ink-muted">
          {data.reevaluation.waiting === 0 || !data.reevaluation.oldestWaitingSince ? (
            "No companies waiting for re-evaluation"
          ) : (
            <>
              {companies(data.reevaluation.waiting)} waiting for re-evaluation · oldest{" "}
              <time
                dateTime={data.reevaluation.oldestWaitingSince}
                title={entryTime(data.reevaluation.oldestWaitingSince)}
              >
                {waitText(data.reevaluation.oldestWaitingSince)}
              </time>
            </>
          )}
        </p>
      )}
    </section>
  );
}
