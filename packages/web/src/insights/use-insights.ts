import { useQuery } from "@tanstack/react-query";
import type { Insights, InsightsPeriod } from "@willy/shared";
import { unwrap } from "../api";
import { useClient } from "../client-context";

/** The Sources and Services sections for a period. */
export function useInsights(period: InsightsPeriod) {
  const client = useClient();
  return useQuery({
    queryKey: ["insights", period],
    queryFn: async () => unwrap<Insights>(await client.insights.$get({ query: { period } })),
  });
}
