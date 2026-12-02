import { useInfiniteQuery } from "@tanstack/react-query";
import type { Transition, TransitionPage, Verdict } from "@willy/shared";
import { User } from "lucide-react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { entryTime } from "../format";
import { useStatusChange } from "../leads/status-change";
import { Button } from "../ui/button";
import { ScrollPanel } from "../ui/scroll-panel";
import { StatusChip } from "../ui/status-chip";
import { QuickEntryPlaceholder } from "./placeholders";

const VERDICT_WORDS: Record<Verdict, string> = {
  below_cutoff: "below the cutoff",
  llm_disqualified: "ruled out by the model",
  no_service_passes: "no service passes",
};

const names = (services: Transition["services"]) => services.map((s) => s.name).join(", ");

function notes(t: Transition): string[] {
  const out: string[] = [];
  if (t.actor === "willy" && t.to === "ready" && t.services.length > 0)
    out.push(`qualified for ${names(t.services)}`);
  if (t.actor === "willy" && t.to === "new" && t.verdict) out.push(VERDICT_WORDS[t.verdict]);
  if (t.to === "contacted" && t.services.length > 0) out.push(`pitched ${names(t.services)}`);
  if (t.to === "won" && t.services.length > 0) out.push(`bought ${names(t.services)}`);
  if (t.reason) out.push(t.reason);
  return out;
}

const DOT =
  "grid size-10 shrink-0 place-items-center rounded-[calc(var(--radius-lg)-var(--space-3))]";

function Entry({ transition: t }: { transition: Transition }) {
  const willy = t.actor === "willy";
  return (
    <article className="grid grid-cols-[40px_minmax(0,1fr)] gap-3">
      <span
        aria-hidden
        className={`${DOT} ${willy ? "bg-accent-soft font-bold text-accent" : "bg-overlay text-ink"}`}
      >
        {willy ? "w" : <User size={18} strokeWidth={1.75} />}
      </span>
      <div className="flex min-w-0 flex-col gap-2 rounded-[calc(var(--radius-lg)-var(--space-3))] px-4 py-3 inset-ring inset-ring-line">
        <p className="m-0">
          status: <StatusChip status={t.to} />
          {notes(t).map((note) => ` · ${note}`)}
        </p>
        <span className="text-caption text-ink-muted">
          {`${willy ? "willy" : "you"} · ${entryTime(t.at)}`}
        </span>
      </div>
    </article>
  );
}

/** The lead's status history, newest first, in a scrolling panel with the quick-entry bar below. */
export function StatusLog({ companyId }: { companyId: string }) {
  const client = useClient();
  const { pending, sending } = useStatusChange();
  const log = useInfiniteQuery({
    queryKey: ["lead", companyId, "log"],
    refetchOnWindowFocus: pending === null && !sending,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: TransitionPage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) =>
      unwrap<TransitionPage>(
        await client.leads[":companyId"].transitions.$get({
          param: { companyId },
          query: pageParam ? { cursor: pageParam } : {},
        }),
      ),
  });
  const items = log.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <section
      aria-labelledby="entries-title"
      className="flex min-w-0 flex-[2.2_1_420px] flex-col gap-4"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="entries-title" className="m-0 text-title">
          Entries
        </h2>
        <span className="text-caption text-ink-muted">newest first</span>
      </div>
      <ScrollPanel label="Status log" footer={<QuickEntryPlaceholder />}>
        {log.isError && <p className="m-0 text-danger-text">Could not load the status log.</p>}
        {items.map((t) => (
          <Entry key={t.id} transition={t} />
        ))}
        {log.hasNextPage && (
          <Button
            variant="pill"
            className="self-center"
            disabled={log.isFetchingNextPage}
            onClick={() => log.fetchNextPage()}
          >
            Load more
          </Button>
        )}
      </ScrollPanel>
    </section>
  );
}
