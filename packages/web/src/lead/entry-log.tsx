import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import type { Entry, LogPage } from "@willy/shared";
import { PenLine } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { useStatusChange } from "../leads/status-change";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { EmptyState } from "../ui/empty-state";
import { ScrollPanel } from "../ui/scroll-panel";
import { StatusEntry, UserEntry } from "./entry";

/** Fired on the window with `{ id }` when a file pill is used. */
export const LEAD_FILE_EVENT = "willy:lead-file";

const deleteWords = (files: number) =>
  files === 0
    ? "This cannot be undone."
    : `${files === 1 ? "Its file is" : `Its ${files} files are`} deleted too. This cannot be undone.`;

/** The lead's entries and status changes, newest first, in a scrolling panel with `footer` pinned below. */
export function EntryLog({ companyId, footer }: { companyId: string; footer: ReactNode }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { pending, sending } = useStatusChange();
  const wrapper = useRef<HTMLElement>(null);
  const focusAfter = useRef<{ id: string; index: number } | null>(null);
  const trigger = useRef<string | null>(null);
  const [deleting, setDeleting] = useState<Entry | null>(null);
  const [problem, setProblem] = useState("");

  const log = useInfiniteQuery({
    queryKey: ["lead", companyId, "log"],
    refetchOnWindowFocus: pending === null && !sending,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: LogPage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) =>
      unwrap<LogPage>(
        await client.leads[":companyId"].log.$get({
          param: { companyId },
          query: pageParam ? { cursor: pageParam } : {},
        }),
      ),
  });
  const items = log.data?.pages.flatMap((p) => p.items) ?? [];
  const entryIds = items.flatMap((i) => (i.kind === "entry" ? [i.entry.id] : []));
  const empty = log.data?.pages[0]?.entryCount === 0;

  const deleteButtons = () => [
    ...(wrapper.current?.querySelectorAll<HTMLElement>("[data-entry-delete]") ?? []),
  ];

  useEffect(() => {
    const target = focusAfter.current;
    if (!target || !log.data || entryIds.includes(target.id)) return;
    focusAfter.current = null;
    const buttons = deleteButtons();
    const next = buttons[Math.min(target.index, buttons.length - 1)];
    (next ?? wrapper.current?.querySelector<HTMLElement>('[role="region"]'))?.focus();
  });

  const remove = async (entry: Entry) => {
    setProblem("");
    focusAfter.current = { id: entry.id, index: entryIds.indexOf(entry.id) };
    try {
      const res = await client.leads[":companyId"].entries[":entryId"].$delete({
        param: { companyId, entryId: entry.id },
      });
      if (!res.ok && res.status !== 404) throw new Error(`request failed (${res.status})`);
      await queryClient.invalidateQueries({ queryKey: ["lead", companyId] });
    } catch {
      focusAfter.current = null;
      setProblem("Could not delete the entry.");
      wrapper.current?.querySelector<HTMLElement>(`[data-entry-delete="${entry.id}"]`)?.focus();
    }
  };

  const refocus = (event: Event) => {
    event.preventDefault();
    if (focusAfter.current) return;
    wrapper.current
      ?.querySelector<HTMLElement>(`[data-entry-delete="${trigger.current}"]`)
      ?.focus();
  };

  return (
    <section ref={wrapper} className="flex min-w-0 flex-[2.2_1_420px] flex-col gap-4">
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="m-0 text-title">Entries</h2>
        <span className="text-caption text-ink-muted">newest first</span>
      </div>
      <div role="status" className="text-danger-text empty:hidden">
        {problem}
      </div>
      <ScrollPanel label="Entries" footer={footer}>
        {log.isError && <p className="m-0 text-danger-text">Could not load the entries.</p>}
        {empty && (
          <EmptyState
            icon={PenLine}
            title="No entries yet. Every sale starts with a first note."
            hint="Write one in the bar below, or drop files on it."
          />
        )}
        {items.map((item) =>
          item.kind === "entry" ? (
            <UserEntry
              key={item.entry.id}
              entry={item.entry}
              onFile={(id) =>
                window.dispatchEvent(new CustomEvent(LEAD_FILE_EVENT, { detail: { id } }))
              }
              onDelete={(entry) => {
                trigger.current = entry.id;
                setDeleting(entry);
              }}
            />
          ) : (
            <StatusEntry key={item.transition.id} transition={item.transition} />
          ),
        )}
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
      {deleting && (
        <ConfirmDialog
          title="Delete this entry?"
          description={deleteWords(deleting.attachments.length)}
          confirmLabel="Delete entry"
          danger
          open
          onOpenChange={(open) => {
            if (!open) setDeleting(null);
          }}
          onCloseAutoFocus={refocus}
          onConfirm={() => void remove(deleting)}
        />
      )}
    </section>
  );
}
