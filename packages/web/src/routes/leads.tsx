import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import {
  type LeadCard,
  type OlderInclude,
  PipelineIdSchema,
  READY_CUTOFF_DEFAULT,
  READY_FILTER_MAX,
  ReadyCutoffSchema,
} from "@willy/shared";
import { Archive, Download, List, MessageSquare, Send } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { AUTH_KEY, useAuth, useSessionLocked } from "../auth/use-auth";
import { useClient } from "../client-context";
import { BoardCard } from "../leads/board-card";
import { BoardDnd, TalkHalves, useDropTarget } from "../leads/board-dnd";
import { rememberBoardSearch } from "../leads/board-link";
import { LeadRow } from "../leads/lead-row";
import { clearLegacyLookedAt, isNewSince, legacyLookedAt } from "../leads/looked-at";
import { OlderList } from "../leads/older-list";
import type { ListName } from "../leads/optimistic";
import { useReadyExport } from "../leads/ready-export";
import { CutoffFilter, FoundByFilter } from "../leads/ready-filters";
import { SearchField } from "../leads/search";
import { useLeadLists } from "../leads/use-lead-lists";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { EmptyState } from "../ui/empty-state";
import { StatusChip } from "../ui/status-chip";

export interface LeadsSearch {
  foundBy?: string[] | undefined;
  cutoff?: number | undefined;
}

const valid = (value: unknown, ok: (v: string) => boolean) => {
  const list = Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string" && ok(v))
    : [];
  const sortedList = [...new Set(list)].sort().slice(0, READY_FILTER_MAX);
  return sortedList.length > 0 ? sortedList : undefined;
};

const cutoffOf = (value: unknown): number | undefined => {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const parsed = ReadyCutoffSchema.safeParse(value);
  return parsed.success && parsed.data !== READY_CUTOFF_DEFAULT ? parsed.data : undefined;
};

/** The Leads page's URL search: the ids of the finding pipelines and the cutoff the Ready column is filtered by, invalid ones dropped. */
export function parseLeadsSearch(search: Record<string, unknown>): LeadsSearch {
  return {
    foundBy: valid(search.foundBy, (v) => PipelineIdSchema.safeParse(v).success),
    cutoff: cutoffOf(search.cutoff),
  };
}

const INCLUDE_ORDER: OlderInclude[] = ["disqualified", "fitting"];

const sorted = (include: OlderInclude[]) => INCLUDE_ORDER.filter((v) => include.includes(v));

const LOAD_MORE = (label: string, onClick: () => void, busy: boolean) => (
  <Button
    variant="ghost"
    className="self-center"
    aria-label={`Load more ${label}`}
    disabled={busy}
    onClick={onClick}
  >
    Load more
  </Button>
);

/** A column of the board; the scroll area is focusable so a keyboard can reach it. */
function Column({
  id,
  dropId,
  scrolls = false,
  overlay,
  children,
}: {
  id: string;
  dropId: string;
  scrolls?: boolean;
  overlay?: ReactNode;
  children: ReactNode;
}) {
  const { setNodeRef, isOver } = useDropTarget(dropId);
  return (
    <section
      ref={setNodeRef}
      aria-labelledby={id}
      className={`relative flex min-w-0 flex-col rounded-lg bg-sunken ${isOver && dropId !== "talks" ? "ring-2 ring-accent" : ""} ${scrolls ? "lg:[contain:size]" : ""}`}
    >
      <div
        tabIndex={scrolls ? 0 : undefined}
        className={`flex min-w-0 flex-col gap-3 rounded-lg p-3 ${scrolls ? "lg:min-h-0 lg:flex-1 lg:overflow-y-auto" : ""}`}
      >
        {children}
      </div>
      {overlay}
    </section>
  );
}

function ColumnHead({
  id,
  list,
  count,
  children,
}: {
  id: string;
  list: ListName;
  count: number;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between px-2 py-1">
      <h2 id={id} data-list-heading={list} tabIndex={-1} className="m-0 flex text-heading">
        {children}
      </h2>
      <span className="text-caption text-ink-muted">{count}</span>
    </div>
  );
}

function Toggle({
  pressed,
  title,
  onClick,
  children,
}: {
  pressed: boolean;
  title: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Button aria-pressed={pressed} title={title} onClick={onClick}>
      <span
        aria-hidden
        className={`relative inline-block h-[18px] w-8 rounded-pill inset-ring inset-ring-line-strong ${pressed ? "bg-accent" : "bg-sunken"} after:absolute after:top-[3px] after:size-3 after:rounded-pill after:transition-[left] after:duration-160 after:content-[''] ${pressed ? "after:left-[17px] after:bg-accent-ink" : "after:left-[3px] after:bg-ink-muted"}`}
      />
      {children}
    </Button>
  );
}

/** Sends a looked-at time for the signed-in user, unless Sign in covers the page; true when the API took it or will never take it. */
function useLookedAtSender() {
  const client = useClient();
  const queryClient = useQueryClient();
  const locked = useSessionLocked();
  const lockedNow = useRef(locked);
  lockedNow.current = locked;
  return useCallback(
    async (at: string) => {
      if (lockedNow.current) return false;
      try {
        const res = await client.auth["looked-at"].$put(
          { json: { at } },
          { init: { keepalive: true } },
        );
        void queryClient.invalidateQueries({ queryKey: AUTH_KEY });
        return res.ok || res.status === 400;
      } catch {
        return false;
      }
    },
    [client, queryClient],
  );
}

/** Moves a time left in browser storage to the user once, and saves the summary's time when the page is left or hidden. */
function useSaveLookedAt(asOf: string | null) {
  const send = useLookedAtSender();
  const { user } = useAuth();
  const locked = useSessionLocked();
  const latest = useRef<string | null>(null);
  const moving = useRef(false);
  useEffect(() => {
    latest.current = asOf ?? latest.current;
  }, [asOf]);
  useEffect(() => {
    const legacy = legacyLookedAt();
    if (user.leadsLookedAt !== null || legacy === null || locked || moving.current) return;
    moving.current = true;
    void send(legacy).then((settled) => {
      if (settled) clearLegacyLookedAt();
      moving.current = false;
    });
  }, [user.leadsLookedAt, locked, send]);
  useEffect(() => {
    const store = () => latest.current && void send(latest.current);
    const onHide = () => document.visibilityState === "hidden" && store();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      store();
    };
  }, [send]);
}

const flat = (pages: { items: LeadCard[] }[] | undefined) => pages?.flatMap((p) => p.items) ?? [];

/** The Leads page: the board, Older and search. */
export function LeadsScreen() {
  const [q, setQ] = useState("");
  const [include, setInclude] = useState<OlderInclude[]>([]);
  const [dragging, setDragging] = useState(false);
  const { foundBy = [], cutoff } = useSearch({ strict: false, select: parseLeadsSearch });
  const cutoffNow = cutoff ?? READY_CUTOFF_DEFAULT;
  const navigate = useNavigate();
  const setSearch = (key: keyof LeadsSearch, next: string[] | number | undefined) =>
    void navigate({
      to: ".",
      search: (prev: Record<string, unknown>) => ({ ...prev, [key]: next }),
      replace: true,
    });
  const setFoundBy = (next: string[]) => setSearch("foundBy", next.length > 0 ? next : undefined);
  const setCutoff = (next: number) =>
    setSearch("cutoff", next === READY_CUTOFF_DEFAULT ? undefined : next);
  useEffect(() => rememberBoardSearch({ foundBy, cutoff }), [foundBy, cutoff]);
  const filtered = foundBy.length > 0;
  const { ready, contacted, inTalks, older, summary, since } = useLeadLists(
    q,
    include,
    { foundBy, cutoff: cutoffNow },
    dragging,
  );
  const data = summary.data;
  const exporting = useReadyExport({ q, foundBy, cutoff: cutoffNow });

  useSaveLookedAt(data?.asOf ?? null);

  const search = useCallback((next: string) => setQ(next), []);
  const toggle = (value: OlderInclude) =>
    setInclude((now) =>
      now.includes(value) ? now.filter((v) => v !== value) : sorted([...now, value]),
    );

  const readyRows = flat(ready.data?.pages);
  const contactedRows = flat(contacted.data?.pages);
  const talkRows = flat(inTalks.data?.pages);
  const olderRows = flat(older.data?.pages);
  const loaded = [ready, contacted, inTalks, older].every(
    (l) => l.isSuccess && !l.isPlaceholderData,
  );
  const nothingMatches =
    q !== "" &&
    !filtered &&
    loaded &&
    readyRows.length + contactedRows.length + talkRows.length + olderRows.length === 0;
  const stillHidden =
    (data?.hidden ?? 0) -
    (include.includes("fitting") ? (data?.fitting ?? 0) : 0) -
    (include.includes("disqualified") ? (data?.disqualified ?? 0) : 0);
  const hiddenOffer = q !== "" && stillHidden > 0 ? stillHidden : 0;
  const fittingOffer = !include.includes("fitting") && (data?.fitting ?? 0) > 0;
  const showHidden = hiddenOffer ? (
    <Button variant="pill" size="sm" onClick={() => setInclude(INCLUDE_ORDER)}>
      {`${hiddenOffer} more in hidden leads — show`}
    </Button>
  ) : null;

  const readyCount = data
    ? `${data.ready} ready${since && data.newlyReady > 0 ? ` · ${data.newlyReady} new since you looked` : ""}`
    : "";
  const announcement = nothingMatches ? `No leads match "${q}".` : readyCount;
  const failed = [ready, contacted, inTalks, older].some((l) => l.isError);

  return (
    <div className="flex min-w-0 flex-col gap-8">
      <header className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <h1 className="m-0 flex-auto text-display">Leads</h1>
        <SearchField value={q} onChange={search} />
      </header>
      <p role="status" className="sr-only">
        {announcement}
      </p>
      {failed && <p className="m-0 text-danger-text">Could not load the leads.</p>}
      {nothingMatches ? (
        <Card className="max-w-md">
          <EmptyState
            icon={List}
            heading="h2"
            title={`No leads match "${q}".`}
            hint="Search covers names, domains and entries."
            action={
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="ghost" onClick={() => search("")}>
                  Clear search
                </Button>
                {showHidden}
              </div>
            }
          />
        </Card>
      ) : (
        <>
          <BoardDnd onDraggingChange={setDragging}>
            <div className="grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[minmax(0,1.45fr)_minmax(0,1fr)_minmax(0,1fr)]">
              <Column id="ready-title" dropId="ready">
                <div className="flex items-center justify-between gap-3 rounded-pill bg-accent-soft py-2 pr-2 pl-4">
                  <h2
                    id="ready-title"
                    data-list-heading="ready"
                    tabIndex={-1}
                    className="m-0 text-title text-accent"
                  >
                    Ready
                  </h2>
                  <span className="flex items-center gap-2">
                    <CutoffFilter value={cutoffNow} onChange={setCutoff} />
                    <FoundByFilter selected={foundBy} onChange={setFoundBy} />
                    {(data?.ready ?? 0) > 0 && (
                      <Button
                        variant="pill"
                        size="sm"
                        title="Download the ready leads as a spreadsheet"
                        aria-disabled={exporting.busy || undefined}
                        onClick={exporting.run}
                      >
                        <Download className="size-4" aria-hidden />
                        {exporting.busy ? "Exporting…" : "Export"}
                      </Button>
                    )}
                    <span className="inline-flex h-8 items-center rounded-pill bg-accent px-4 text-label text-on-pastel">
                      {readyCount}
                    </span>
                  </span>
                </div>
                {exporting.error && (
                  <p role="alert" className="m-0 px-4 text-caption text-danger-text">
                    {exporting.error}
                  </p>
                )}
                {readyRows.map((lead) => (
                  <LeadRow
                    key={lead.companyId}
                    lead={lead}
                    cutoff={cutoffNow}
                    isNew={lead.readyAt !== null && isNewSince(lead.readyAt, since)}
                  />
                ))}
                {ready.isSuccess && readyRows.length === 0 && (
                  <ReadyEmpty
                    q={q}
                    filtered={filtered || cutoffNow > READY_CUTOFF_DEFAULT}
                    onClearFilter={() => {
                      setFoundBy([]);
                      setCutoff(READY_CUTOFF_DEFAULT);
                    }}
                  />
                )}
                {ready.hasNextPage &&
                  LOAD_MORE("ready leads", () => ready.fetchNextPage(), ready.isFetchingNextPage)}
              </Column>

              <Column id="contacted-title" dropId="contacted" scrolls>
                <ColumnHead id="contacted-title" list="contacted" count={data?.contacted ?? 0}>
                  <StatusChip status="contacted" />
                </ColumnHead>
                {contactedRows.map((lead) => (
                  <BoardCard key={lead.companyId} lead={lead} />
                ))}
                {contacted.isSuccess && contactedRows.length === 0 && (
                  <Card className="bg-transparent p-3 shadow-none">
                    <EmptyState
                      icon={Send}
                      title={q ? "No matches." : "No one contacted yet. The territory's wide open."}
                      hint={q ? undefined : "Mark a ready lead contacted and it moves here."}
                    />
                  </Card>
                )}
                {contacted.hasNextPage &&
                  LOAD_MORE(
                    "contacted leads",
                    () => contacted.fetchNextPage(),
                    contacted.isFetchingNextPage,
                  )}
              </Column>

              <Column id="talks-title" dropId="talks" scrolls overlay={<TalkHalves />}>
                <ColumnHead id="talks-title" list="inTalks" count={data?.inTalks ?? 0}>
                  In talks
                </ColumnHead>
                {talkRows.map((lead) => (
                  <BoardCard key={lead.companyId} lead={lead} />
                ))}
                {inTalks.isSuccess && talkRows.length === 0 && (
                  <Card className="bg-transparent p-3 shadow-none">
                    <EmptyState
                      icon={MessageSquare}
                      title={q ? "No matches." : "Nobody's talking yet. Keep your shoes shined."}
                      hint={q ? undefined : "Leads you've contacted move here when they reply."}
                    />
                  </Card>
                )}
                {inTalks.hasNextPage &&
                  LOAD_MORE(
                    "in-talks leads",
                    () => inTalks.fetchNextPage(),
                    inTalks.isFetchingNextPage,
                  )}
              </Column>
            </div>
          </BoardDnd>

          <section aria-labelledby="older-title" className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center gap-3 px-4">
              <h2
                id="older-title"
                data-list-heading="older"
                tabIndex={-1}
                className="m-0 text-title text-ink-muted"
              >
                Older
              </h2>
              <span className="flex-auto text-caption text-ink-muted">
                closed leads, most recent first
              </span>
              {showHidden}
              <div className="flex flex-wrap gap-2">
                <Toggle
                  pressed={include.includes("disqualified")}
                  title="Adds disqualified and do not contact leads to this list"
                  onClick={() => toggle("disqualified")}
                >
                  Show disqualified
                </Toggle>
                <Toggle
                  pressed={include.includes("fitting")}
                  title="Adds new leads still being fitted to this list"
                  onClick={() => toggle("fitting")}
                >
                  {`Being fitted (${data?.fitting ?? 0})`}
                </Toggle>
              </div>
            </div>
            <div className="flex flex-col gap-1 rounded-lg bg-sunken p-2">
              <OlderList leads={olderRows} />
              {older.isSuccess && olderRows.length === 0 && (
                <div className="p-4">
                  <EmptyState
                    icon={Archive}
                    title={
                      q
                        ? "No closed leads match."
                        : "Nothing closed yet. Every order starts with a knock on the door."
                    }
                    hint={q ? undefined : "Won, lost and cold leads collect here."}
                    action={
                      !q && fittingOffer ? (
                        <Button variant="pill" size="sm" onClick={() => toggle("fitting")}>
                          {`${data?.fitting === 1 ? "1 lead is" : `${data?.fitting} leads are`} still being fitted — show`}
                        </Button>
                      ) : undefined
                    }
                  />
                </div>
              )}
              {older.hasNextPage &&
                LOAD_MORE("older leads", () => older.fetchNextPage(), older.isFetchingNextPage)}
            </div>
          </section>
        </>
      )}
    </div>
  );
}

function ReadyEmpty({
  q,
  filtered,
  onClearFilter,
}: {
  q: string;
  filtered: boolean;
  onClearFilter: () => void;
}) {
  if (filtered)
    return (
      <Card className="bg-transparent shadow-none">
        <EmptyState
          icon={List}
          title="No ready leads match the filter."
          action={
            <Button size="sm" variant="ghost" onClick={onClearFilter}>
              Clear filter
            </Button>
          }
        />
      </Card>
    );
  if (q) return <p className="m-0 px-2 text-caption text-ink-muted">No matches.</p>;
  return (
    <Card className="bg-transparent shadow-none">
      <EmptyState
        icon={List}
        title="No leads today. Even Willy took Sundays off."
        hint={'"A salesman is got to dream, boy."'}
      />
    </Card>
  );
}
