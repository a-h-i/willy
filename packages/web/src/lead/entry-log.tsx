import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { type Entry, LIVE, type LogPage } from "@willy/shared";
import { PenLine } from "lucide-react";
import {
  type DragEvent as ReactDragEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { unwrap } from "../api";
import { useAuth } from "../auth/use-auth";
import { useClient } from "../client-context";
import { useStatusChange } from "../leads/status-change";
import { useLiveApply } from "../live/apply";
import { rememberAsOf } from "../live/as-of";
import { useLive } from "../live/provider";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { EmptyState } from "../ui/empty-state";
import { ScrollPanel } from "../ui/scroll-panel";
import { StatusEntry, UserEntry } from "./entry";
import { FileIntake } from "./file-intake";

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
  const live = useLive().state === "live";
  const wrapper = useRef<HTMLElement>(null);
  const focusAfter = useRef<{ id: string; index: number } | null>(null);
  const trigger = useRef<string | null>(null);
  const [deleting, setDeleting] = useState<Entry | null>(null);
  const [problem, setProblem] = useState("");
  const { attachments } = useAuth();
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const intake = useRef<((files: File[]) => void) | null>(null);

  useEffect(() => {
    const keepPage = (e: Event) => {
      if ((e as globalThis.DragEvent).dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    window.addEventListener("dragover", keepPage);
    window.addEventListener("drop", keepPage);
    return () => {
      window.removeEventListener("dragover", keepPage);
      window.removeEventListener("drop", keepPage);
    };
  }, []);

  const log = useInfiniteQuery({
    queryKey: ["lead", companyId, "log"],
    refetchOnWindowFocus: pending === null && !sending && !live,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: LogPage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) => {
      const res = await client.leads[":companyId"].log.$get({
        param: { companyId },
        query: pageParam ? { cursor: pageParam } : {},
      });
      rememberAsOf(queryClient, ["lead", companyId, "log"], res);
      return unwrap<LogPage>(res);
    },
  });
  useLiveApply([LIVE.leadLog(companyId)], pending !== null || sending);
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

  const carriesFiles = (e: ReactDragEvent) =>
    attachments && e.dataTransfer?.types.includes("Files");
  const dropHandlers = {
    onDragEnter: (e: ReactDragEvent) => {
      if (!carriesFiles(e)) return;
      dragDepth.current += 1;
      setDragging(true);
    },
    onDragOver: (e: ReactDragEvent) => {
      if (carriesFiles(e)) e.preventDefault();
    },
    onDragLeave: (e: ReactDragEvent) => {
      if (!carriesFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop: (e: ReactDragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      dragDepth.current = 0;
      setDragging(false);
      const files = Array.from(e.dataTransfer?.files ?? []);
      intake.current?.(files);
    },
  };

  const refocus = (event: Event) => {
    event.preventDefault();
    if (focusAfter.current) return;
    wrapper.current
      ?.querySelector<HTMLElement>(`[data-entry-delete="${trigger.current}"]`)
      ?.focus();
  };

  return (
    <FileIntake value={intake}>
      <section ref={wrapper} className="flex min-w-0 flex-[2.2_1_420px] flex-col gap-4">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="m-0 text-title">Entries</h2>
          <span className="text-caption text-ink-muted">newest first</span>
        </div>
        <div role="status" className="text-danger-text empty:hidden">
          {problem}
        </div>
        <div
          {...dropHandlers}
          className={`relative rounded-lg ${dragging ? "outline-2 -outline-offset-4 outline-line-strong outline-dashed" : ""}`}
        >
          <ScrollPanel label="Entries" footer={footer}>
            {log.isError && <p className="m-0 text-danger-text">Could not load the entries.</p>}
            {empty && (
              <EmptyState
                icon={PenLine}
                title={
                  items.length === 0
                    ? "No entries yet. Every sale starts with a first note."
                    : "No notes yet. Every sale starts with a first note."
                }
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
          {dragging && (
            <p className="pointer-events-none absolute inset-x-0 top-4 m-0 text-center text-caption text-ink-muted">
              Drop files to attach them
            </p>
          )}
        </div>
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
    </FileIntake>
  );
}
