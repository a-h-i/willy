import { useInfiniteQuery } from "@tanstack/react-query";
import type { FitHistoryPage, FitSnapshotView } from "@willy/shared";
import { useEffect, useRef, useState } from "react";
import { useClient } from "../client-context";

const PAGE = 20;
const PREFETCH_AT = 10;

export interface FitHistory {
  fit: FitSnapshotView;
  index: number;
  total: number;
  older(): void;
  newer(): void;
  toLatest(): void;
  atLatest: boolean;
  atOldest: boolean;
  newFit: boolean;
  loading: boolean;
}

/** A service's fits newest first: the latest from the lead, the rest in pages of 20 fetched once `enabled`. */
export function useFitHistory(
  companyId: string,
  slug: string,
  latest: FitSnapshotView,
  total: number,
  enabled = true,
): FitHistory {
  const client = useClient();
  const [shown, setShown] = useState<FitSnapshotView | null>(null);
  const [leftAt, setLeftAt] = useState<string | null>(null);

  const query = useInfiniteQuery({
    queryKey: ["lead", companyId, "fits", slug],
    enabled,
    initialPageParam: 0,
    queryFn: async ({ pageParam }): Promise<FitHistoryPage> => {
      const res = await client.leads[":companyId"].fits[":serviceSlug"].$get({
        param: { companyId, serviceSlug: slug },
        query: { offset: String(pageParam), limit: String(PAGE) },
      });
      if (!res.ok) throw new Error(`request failed (${res.status})`);
      return (await res.json()) as FitHistoryPage;
    },
    getNextPageParam: (last) => {
      const next = last.offset + last.items.length;
      return next < last.total ? next : undefined;
    },
  });

  const seenLatest = useRef(latest.id);
  const { refetch } = query;
  useEffect(() => {
    if (seenLatest.current === latest.id) return;
    seenLatest.current = latest.id;
    if (enabled) void refetch();
  }, [latest.id, enabled, refetch]);

  const pages = query.data?.pages ?? [];
  const byId = new Map(
    [...pages.flatMap((p) => p.items), ...(shown ? [shown] : []), latest].map((f) => [f.id, f]),
  );
  const fits = [...byId.values()].sort((a, b) => b.seq - a.seq);
  const found = fits.findIndex((f) => f.id === shown?.id);
  const index = Math.max(found, 0);
  const lastOffset = pages.at(-1)?.offset ?? 0;

  const show = (i: number) => {
    const target = fits[i];
    if (!target) {
      if (i >= fits.length && query.hasNextPage && !query.isFetching) void query.fetchNextPage();
      return;
    }
    setShown(i === 0 ? null : target);
    setLeftAt(i === 0 ? null : (leftAt ?? latest.id));
    if (i - lastOffset >= PREFETCH_AT && query.hasNextPage && !query.isFetching) {
      void query.fetchNextPage();
    }
  };

  return {
    fit: fits[index] as FitSnapshotView,
    index,
    total: Math.max(total, fits.length),
    older: () => show(index + 1),
    newer: () => show(index - 1),
    toLatest: () => show(0),
    atLatest: index === 0,
    atOldest: index >= fits.length - 1 && !query.hasNextPage,
    newFit: leftAt !== null && leftAt !== latest.id,
    loading: enabled && query.isPending,
  };
}
