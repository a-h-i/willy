import { type InsightsPeriod, InsightsPeriodSchema } from "@willy/shared";

export interface InsightsSearch {
  period?: InsightsPeriod | undefined;
  service?: string | undefined;
}

/** The Insights page's URL search: the period and service, anything invalid dropped. */
export function parseInsightsSearch(search: Record<string, unknown>): InsightsSearch {
  const period = InsightsPeriodSchema.safeParse(search.period);
  return {
    period: period.success ? period.data : undefined,
    service:
      typeof search.service === "string" && search.service !== "" ? search.service : undefined,
  };
}
