import {
  type InfiniteData,
  keepPreviousData,
  type UseInfiniteQueryResult,
  type UseQueryResult,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type LeadCardPage,
  type LeadSummary,
  type OlderInclude,
  READY_CUTOFF_DEFAULT,
  readyQueryParams,
} from "@willy/shared";
import { useMemo, useState } from "react";
import { unwrap } from "../api";
import { useAuth } from "../auth/use-auth";
import { useClient } from "../client-context";
import { rememberAsOf } from "../live/as-of";
import { useLiveBoard } from "../live/board";
import { useLive } from "../live/provider";
import { LEAD_KEYS, type ReadyFilter } from "./lead-keys";
import { legacyLookedAt } from "./looked-at";
import { type ListName, overlayList, overlaySummary, type ShownMove } from "./optimistic";
import { useStatusChange } from "./status-change";

export { LEAD_KEYS, type ReadyFilter };

const paging = {
  placeholderData: keepPreviousData,
  initialPageParam: undefined as string | undefined,
  getNextPageParam: (last: LeadCardPage) => last.nextCursor ?? undefined,
};

/** The four board lists and the summary for one search, with Ready and its count narrowed to `filter`, with the shown moves applied, kept current by `willy.leads` and refetched on focus only while not live or held; `since` is the user's looked-at time read when the page opened. */
export function useLeadLists(
  q: string,
  include: OlderInclude[],
  filter: ReadyFilter,
  dragging = false,
) {
  const client = useClient();
  const queryClient = useQueryClient();
  const { pending, sending, moves } = useStatusChange();
  const held = pending !== null || sending || dragging;
  const live = useLive().state === "live";
  useLiveBoard(held);
  const polling = { refetchOnWindowFocus: !held && !live };
  const { user } = useAuth();
  const [since] = useState(() => user.leadsLookedAt ?? legacyLookedAt());
  const search = q === "" ? {} : { q };
  const narrowed = readyQueryParams(filter);
  const query = (pageParam: string | undefined) => ({
    ...search,
    ...(pageParam && { cursor: pageParam }),
  });

  const ready = useInfiniteQuery({
    queryKey: LEAD_KEYS.ready(q, filter),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam, queryKey }) => {
      const res = await client.leads.ready.$get({ query: { ...query(pageParam), ...narrowed } });
      rememberAsOf(queryClient, queryKey, res);
      return unwrap<LeadCardPage>(res);
    },
  });
  const contacted = useInfiniteQuery({
    queryKey: LEAD_KEYS.contacted(q),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam, queryKey }) => {
      const res = await client.leads.contacted.$get({ query: query(pageParam) });
      rememberAsOf(queryClient, queryKey, res);
      return unwrap<LeadCardPage>(res);
    },
  });
  const inTalks = useInfiniteQuery({
    queryKey: LEAD_KEYS.inTalks(q),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam, queryKey }) => {
      const res = await client.leads["in-talks"].$get({ query: query(pageParam) });
      rememberAsOf(queryClient, queryKey, res);
      return unwrap<LeadCardPage>(res);
    },
  });
  const older = useInfiniteQuery({
    queryKey: LEAD_KEYS.older(q, include, filter.cutoff),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam, queryKey }) => {
      const res = await client.leads.older.$get({
        query: {
          ...query(pageParam),
          ...(include.length > 0 && { include: include.join(",") }),
          ...(filter.cutoff !== READY_CUTOFF_DEFAULT && { cutoff: String(filter.cutoff) }),
        },
      });
      rememberAsOf(queryClient, queryKey, res);
      return unwrap<LeadCardPage>(res);
    },
  });
  const summary = useQuery({
    queryKey: LEAD_KEYS.summary(q, since, filter),
    placeholderData: keepPreviousData,
    ...polling,
    queryFn: async ({ queryKey }) => {
      const res = await client.leads.summary.$get({
        query: { ...search, ...narrowed, ...(since && { since }) },
      });
      rememberAsOf(queryClient, queryKey, res);
      return unwrap<LeadSummary>(res);
    },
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
