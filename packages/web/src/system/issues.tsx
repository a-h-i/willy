import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { type Issue, type IssuePage, LIVE } from "@willy/shared";
import { CircleCheck } from "lucide-react";
import { useState } from "react";
import { guarded, unwrap } from "../api";
import { useClient } from "../client-context";
import { relativeTime, shortDate } from "../format";
import { useLiveApply } from "../live/apply";
import { rememberAsOf } from "../live/as-of";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { ReadField } from "../ui/field";
import { RowCard } from "../ui/row-card";
import { ListWell } from "../ui/section";
import { Tabs } from "../ui/tabs";

type State = "open" | "resolved";

function useIssues(state: State) {
  const client = useClient();
  const queryClient = useQueryClient();
  useLiveApply([LIVE.issues(state)]);
  return useInfiniteQuery({
    queryKey: ["issues", state],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: IssuePage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) => {
      const res = await client.issues.$get({
        query: pageParam ? { state, cursor: pageParam } : { state },
      });
      rememberAsOf(queryClient, ["issues", state], res);
      return unwrap<IssuePage>(res);
    },
  });
}

const LEVEL =
  "inline-flex h-6 flex-none items-center rounded-pill px-3 text-caption font-semibold ring-1 ring-inset";
const LEVELS = {
  error: `${LEVEL} text-danger-text ring-danger-text`,
  warning: `${LEVEL} text-ink-muted ring-line-strong`,
};

function IssueRow({
  issue,
  now,
  onResolve,
  resolving,
}: {
  issue: Issue;
  now: number;
  onResolve?: () => void;
  resolving: boolean;
}) {
  const [open, setOpen] = useState(false);
  const details = Object.entries(issue.detail);
  return (
    <RowCard
      name={issue.title}
      chips={<span className={LEVELS[issue.level]}>{issue.level}</span>}
      facts={[
        `${issue.source} · ${issue.kind}`,
        `${issue.count} events`,
        `first seen ${shortDate(issue.firstSeenAt)}`,
        `last seen ${relativeTime(issue.lastSeenAt, now)}`,
      ]}
      actions={
        onResolve && (
          <Button
            size="sm"
            aria-label={`Resolve ${issue.title}`}
            disabled={resolving}
            onClick={onResolve}
          >
            Resolve
          </Button>
        )
      }
      open={open}
      onOpenChange={setOpen}
      toggleLabel="Details"
      openLabel="Hide"
    >
      <div className="flex flex-col gap-4">
        <pre className="m-0 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-sunken p-4 font-mono text-evidence text-ink">
          {issue.lastMessage || "No message"}
        </pre>
        {details.map(([key, value]) => (
          <ReadField key={key} label={key} block mono>
            {value}
          </ReadField>
        ))}
      </div>
    </RowCard>
  );
}

function IssueList({ state, onError }: { state: State; onError: (msg: string | null) => void }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const issues = useIssues(state);
  const items = issues.data?.pages.flatMap((p) => p.items) ?? [];
  const [pending, setPending] = useState<string[]>([]);
  const resolve = async (id: string) => {
    setPending((cur) => [...cur, id]);
    onError(null);
    await guarded(async () => {
      const res = await client.issues[":id"].resolve.$post({ param: { id } });
      if (!res.ok) return onError("Could not resolve the issue.");
      await queryClient.invalidateQueries({ queryKey: ["issues"] });
    }, onError);
    setPending((cur) => cur.filter((p) => p !== id));
  };
  if (issues.isError) return <p className="m-0 text-danger-text">Could not load issues.</p>;
  if (!issues.data) return null;
  if (items.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={CircleCheck}
          title={
            state === "open"
              ? "Attention must be paid — and right now nothing needs it."
              : "Nothing resolved yet."
          }
          hint={
            state === "open"
              ? "Warnings and errors from willy and its workers show here."
              : "Issues you resolve move here."
          }
        />
      </Card>
    );
  }
  const now = Date.now();
  return (
    <div className="flex flex-col gap-4">
      <ListWell label="Issues">
        {items.map((issue) => (
          <IssueRow
            key={issue.id}
            issue={issue}
            now={now}
            resolving={pending.includes(issue.id)}
            onResolve={state === "open" ? () => resolve(issue.id) : undefined}
          />
        ))}
      </ListWell>
      {issues.hasNextPage && (
        <Button
          variant="pill"
          className="self-center"
          disabled={issues.isFetchingNextPage}
          onClick={() => issues.fetchNextPage()}
        >
          Load more
        </Button>
      )}
    </div>
  );
}

/** Problems grouped by cause, open and resolved. */
export function Issues() {
  const [error, setError] = useState<string | null>(null);
  const open = useIssues("open");
  const openCount = open.data?.pages[0]?.openCount;
  return (
    <section aria-labelledby="issues-title" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="issues-title" className="m-0 text-title">
          Issues
        </h2>
        {openCount !== undefined && (
          <span className="text-caption text-ink-muted">{`${openCount} open · warning and error`}</span>
        )}
      </div>
      {error && <p className="m-0 text-danger-text">{error}</p>}
      <Tabs
        label="Issue state"
        items={[
          { value: "open", label: "Open", content: <IssueList state="open" onError={setError} /> },
          {
            value: "resolved",
            label: "Resolved",
            content: <IssueList state="resolved" onError={setError} />,
          },
        ]}
      />
    </section>
  );
}
