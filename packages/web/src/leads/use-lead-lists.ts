import {
  type InfiniteData,
  keepPreviousData,
  type UseInfiniteQueryResult,
  type UseQueryResult,
  useInfiniteQuery,
  useQuery,
} from "@tanstack/react-query";
import type { LeadCardPage, LeadSummary, OlderInclude } from "@willy/shared";
import { useMemo, useState } from "react";
import { unwrap } from "../api";
import { useAuth } from "../auth/use-auth";
import { useClient } from "../client-context";
import { legacyLookedAt } from "./looked-at";
import { type ListName, overlayList, overlaySummary, type ShownMove } from "./optimistic";
import { useStatusChange } from "./status-change";

export const LEAD_KEYS = {
  all: ["leads"] as const,
  ready: (q: string, filter: ReadyFilter) => ["leads", "ready", q, filter] as const,
  contacted: (q: string) => ["leads", "contacted", q] as const,
  inTalks: (q: string) => ["leads", "inTalks", q] as const,
  older: (q: string, include: OlderInclude[]) => ["leads", "older", q, include] as const,
  summary: (q: string, since: string | null, filter: ReadyFilter) =>
    ["leads", "summary", q, since, filter] as const,
};

/** The service slugs and source ids that narrow Ready; empty means all. */
export interface ReadyFilter {
  services: string[];
  sources: string[];
}

const REFETCH_MS = 15_000;

const paging = {
  placeholderData: keepPreviousData,
  initialPageParam: undefined as string | undefined,
  getNextPageParam: (last: LeadCardPage) => last.nextCursor ?? undefined,
};

/** The four board lists and the summary for one search, with Ready and its count narrowed to `filter`, with the shown moves applied, polled except while a move is held or being sent or a card is dragged; `since` is the user's looked-at time read when the page opened. */
export function useLeadLists(
  q: string,
  include: OlderInclude[],
  filter: ReadyFilter,
  dragging = false,
) {
  const client = useClient();
  const { pending, sending, moves } = useStatusChange();
  const held = pending !== null || sending || dragging;
  const polling = {
    refetchInterval: held ? (false as const) : REFETCH_MS,
    refetchOnWindowFocus: !held,
  };
  const { user } = useAuth();
  const [since] = useState(() => user.leadsLookedAt ?? legacyLookedAt());
  const search = q === "" ? {} : { q };
  const narrowed = {
    ...(filter.services.length > 0 && { services: filter.services.join(",") }),
    ...(filter.sources.length > 0 && { sources: filter.sources.join(",") }),
  };
  const query = (pageParam: string | undefined) => ({
    ...search,
    ...(pageParam && { cursor: pageParam }),
  });

  const ready = useInfiniteQuery({
    queryKey: LEAD_KEYS.ready(q, filter),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam }) =>
      unwrap<LeadCardPage>(
        await client.leads.ready.$get({ query: { ...query(pageParam), ...narrowed } }),
      ),
  });
  const contacted = useInfiniteQuery({
    queryKey: LEAD_KEYS.contacted(q),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam }) =>
      unwrap<LeadCardPage>(await client.leads.contacted.$get({ query: query(pageParam) })),
  });
  const inTalks = useInfiniteQuery({
    queryKey: LEAD_KEYS.inTalks(q),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam }) =>
      unwrap<LeadCardPage>(await client.leads["in-talks"].$get({ query: query(pageParam) })),
  });
  const older = useInfiniteQuery({
    queryKey: LEAD_KEYS.older(q, include),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam }) =>
      unwrap<LeadCardPage>(
        await client.leads.older.$get({
          query: { ...query(pageParam), ...(include.length > 0 && { include: include.join(",") }) },
        }),
      ),
  });
  const summary = useQuery({
    queryKey: LEAD_KEYS.summary(q, since, filter),
    placeholderData: keepPreviousData,
    ...polling,
    queryFn: async () =>
      unwrap<LeadSummary>(
        await client.leads.summary.$get({
          query: { ...search, ...narrowed, ...(since && { since }) },
        }),
      ),
  });

  return {
    ready: useShownList("ready", ready, moves),
    contacted: useShownList("contacted", contacted, moves),
    inTalks: useShownList("inTalks", inTalks, moves),
    older: useShownList("older", older, moves),
    summary: useShownSummary(summary, moves),
    since,
  };
}

type ListResult = UseInfiniteQueryResult<InfiniteData<LeadCardPage>>;

/** A list query's result with the shown moves on its pages. */
function useShownList(name: ListName, result: ListResult, moves: readonly ShownMove[]): ListResult {
  const { data, dataUpdatedAt } = result;
  const shown = useMemo(
    () => overlayList(name, data, moves, dataUpdatedAt),
    [name, data, moves, dataUpdatedAt],
  );
  return { ...result, data: shown } as ListResult;
}

/** The summary query's result with the shown moves counted. */
function useShownSummary(
  result: UseQueryResult<LeadSummary>,
  moves: readonly ShownMove[],
): UseQueryResult<LeadSummary> {
  const { data, dataUpdatedAt } = result;
  const shown = useMemo(
    () => overlaySummary(data, moves, dataUpdatedAt),
    [data, moves, dataUpdatedAt],
  );
  return { ...result, data: shown } as UseQueryResult<LeadSummary>;
}
