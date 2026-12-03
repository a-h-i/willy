import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { InsightsPeriod, SignalsSection } from "@willy/shared";
import { unwrap } from "../api";
import { useClient } from "../client-context";

/** The Signals section for a period, for all services or one by slug. */
export function useSignals(period: InsightsPeriod, service: string | undefined) {
  const client = useClient();
  return useQuery({
    placeholderData: keepPreviousData,
    queryKey: ["insights", "signals", period, service ?? null],
    queryFn: async () =>
      unwrap<SignalsSection>(
        await client.insights.signals.$get({
          query: service ? { period, service } : { period },
        }),
      ),
  });
}
