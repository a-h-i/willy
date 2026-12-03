import { useInfiniteQuery } from "@tanstack/react-query";
import type { ContactRole, DraftVersions, LeadSlots } from "@willy/shared";
import type { ApiClient } from "../../api";
import { useClient } from "../../client-context";

const PAGE = 20;

/** The lead's draft slots; under `["lead", id]`, so a live lead payload refreshes it too. */
export const slotsQuery = (client: ApiClient, companyId: string) => ({
  queryKey: ["lead", companyId, "drafts"] as const,
  queryFn: async () => {
    const res = await client.leads[":companyId"].drafts.$get({ param: { companyId } });
    if (!res.ok) throw new Error(`request failed (${res.status})`);
    return (await res.json()) as LeadSlots;
  },
});

/** A slot's versions newest first, in pages of 20, fetched once `enabled`. */
export function useDraftVersions(
  companyId: string,
  slug: string,
  role: ContactRole,
  enabled: boolean,
) {
  const client = useClient();
  const query = useInfiniteQuery({
    queryKey: ["lead", companyId, "drafts", "versions", slug, role],
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const res = await client.leads[":companyId"].drafts.versions.$get({
        param: { companyId },
        query: {
          service: slug,
          role,
          limit: String(PAGE),
          ...(pageParam && { cursor: pageParam }),
        },
      });
      if (!res.ok) throw new Error(`request failed (${res.status})`);
      return (await res.json()) as DraftVersions;
    },
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  return {
    items: query.data?.pages.flatMap((p) => p.items) ?? [],
    hasMore: query.hasNextPage,
    fetching: query.isFetching,
    fetchMore: () => void query.fetchNextPage(),
  };
}
