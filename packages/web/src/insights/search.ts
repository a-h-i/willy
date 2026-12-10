import { type InsightsPeriod, InsightsPeriodSchema } from "@willy/shared";

export interface InsightsSearch {
  period?: InsightsPeriod | undefined;
}

/** The Insights page's URL search: the period, anything invalid dropped. */
export function parseInsightsSearch(search: Record<string, unknown>): InsightsSearch {
  const period = InsightsPeriodSchema.safeParse(search.period);
  return { period: period.success ? period.data : undefined };
}
