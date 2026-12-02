import { keepPreviousData, useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { LeadCardPage, LeadSummary, OlderInclude } from "@willy/shared";
import { useState } from "react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { readLookedAt } from "./looked-at";
import { useStatusChange } from "./status-change";

export const LEAD_KEYS = {
  all: ["leads"] as const,
  ready: (q: string) => ["leads", "ready", q] as const,
  contacted: (q: string) => ["leads", "contacted", q] as const,
  inTalks: (q: string) => ["leads", "inTalks", q] as const,
  older: (q: string, include: OlderInclude[]) => ["leads", "older", q, include] as const,
  summary: (q: string, since: string | null) => ["leads", "summary", q, since] as const,
};

const REFETCH_MS = 15_000;

const paging = {
  placeholderData: keepPreviousData,
  initialPageParam: undefined as string | undefined,
  getNextPageParam: (last: LeadCardPage) => last.nextCursor ?? undefined,
};

/** The four board lists and the summary for one search, polled except while a move is held or being sent or a card is dragged; `since` is the stored time read when the page opened. */
export function useLeadLists(q: string, include: OlderInclude[], dragging = false) {
  const client = useClient();
  const { pending, sending } = useStatusChange();
  const held = pending !== null || sending || dragging;
  const polling = {
    refetchInterval: held ? (false as const) : REFETCH_MS,
    refetchOnWindowFocus: !held,
  };
  const [since] = useState(readLookedAt);
  const search = q === "" ? {} : { q };
  const query = (pageParam: string | undefined) => ({
    ...search,
    ...(pageParam && { cursor: pageParam }),
  });

  const ready = useInfiniteQuery({
    queryKey: LEAD_KEYS.ready(q),
    ...paging,
    ...polling,
    queryFn: async ({ pageParam }) =>
      unwrap<LeadCardPage>(await client.leads.ready.$get({ query: query(pageParam) })),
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
    queryKey: LEAD_KEYS.summary(q, since),
    placeholderData: keepPreviousData,
    ...polling,
    queryFn: async () =>
      unwrap<LeadSummary>(
        await client.leads.summary.$get({ query: { ...search, ...(since && { since }) } }),
      ),
  });

  return { ready, contacted, inTalks, older, summary, since };
}
