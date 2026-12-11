import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LIVE, type QueueGroup, type QueueView } from "@willy/shared";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { useLiveApply } from "../live/apply";
import { rememberAsOf } from "../live/as-of";
import { Card } from "../ui/card";
import { Section } from "../ui/section";

const QUEUE_KEY = ["queue"] as const;

/** What a group's jobs need: their capabilities, an any-of set, or the job type when they need none. */
function capabilityText(group: QueueGroup) {
  const parts = [
    ...group.requires,
    ...(group.requiresAny.length > 0 ? [`any of ${group.requiresAny.join(", ")}`] : []),
  ];
  return parts.length > 0 ? parts.join(", ") : group.type;
}

const figure = "w-24 px-3 py-2 text-right font-mono text-evidence";

/** The job queue per capability, with the groups no live worker offers marked, kept current by `willy.queue`. */
export function Queue() {
  const client = useClient();
  const queryClient = useQueryClient();
  useLiveApply([LIVE.queue]);
  const queue = useQuery({
    queryKey: QUEUE_KEY,
    queryFn: async () => {
      const res = await client.queue.$get();
      rememberAsOf(queryClient, QUEUE_KEY, res);
      return unwrap<QueueView>(res);
    },
  });
  const groups = queue.data?.groups;
  return (
    <Section title="Queue">
      {queue.isError && <p className="m-0 text-danger-text">Could not load the queue.</p>}
      {groups?.length === 0 && <p className="m-0 text-ink-muted">Nothing queued</p>}
      {groups && groups.length > 0 && (
        <Card className="overflow-x-auto" tabIndex={0} aria-label="Queue table">
          <table aria-label="Queue" className="w-full min-w-96 border-collapse text-body">
            <thead>
              <tr className="text-caption text-ink-muted">
                <th scope="col" className="px-3 pb-2 text-left font-medium">
                  needs
                </th>
                <th scope="col" className="w-24 px-3 pb-2 text-right font-medium">
                  waiting
                </th>
                <th scope="col" className="w-24 px-3 pb-2 text-right font-medium">
                  running
                </th>
                <th scope="col" className="px-3 pb-2 text-left font-medium">
                  <span className="sr-only">offered</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr
                  key={`${g.type}|${g.requires.join(",")}|${g.requiresAny.join(",")}`}
                  className="border-t border-line"
                >
                  <th
                    scope="row"
                    title={capabilityText(g)}
                    className="max-w-0 truncate px-3 py-2 text-left font-medium"
                  >
                    {capabilityText(g)}
                  </th>
                  <td className={figure}>{g.waiting}</td>
                  <td className={`${figure} ${g.running === 0 ? "text-ink-muted" : ""}`}>
                    {g.running}
                  </td>
                  <td className="px-3 py-2 text-caption text-danger-text">
                    {g.offered ? "" : "no worker offers it"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      )}
    </Section>
  );
}
