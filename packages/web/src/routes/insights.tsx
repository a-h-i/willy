import { useNavigate, useSearch } from "@tanstack/react-router";
import { DEFAULT_INSIGHTS_PERIOD, type InsightsPeriod, InsightsPeriodSchema } from "@willy/shared";
import { FoundByCard } from "../insights/found-by";
import { parseInsightsSearch } from "../insights/search";
import { ServicesCard } from "../insights/services";
import { useInsights } from "../insights/use-insights";
import { InlineSelect } from "../ui/field";

const PERIODS: { value: InsightsPeriod; label: string }[] = [
  { value: "30d", label: "Last 30 days" },
  { value: "90d", label: "Last 90 days" },
  { value: "12m", label: "Last 12 months" },
  { value: "all", label: "All time" },
];

/** How leads from each source went on, for a period. */
export function InsightsScreen() {
  const search = useSearch({ strict: false, select: parseInsightsSearch });
  const navigate = useNavigate();
  const period = search.period ?? DEFAULT_INSIGHTS_PERIOD;
  const insights = useInsights(period);
  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="m-0 text-display">Insights</h1>
        <InlineSelect
          label="Period"
          value={period}
          onChange={(e) => {
            const chosen = InsightsPeriodSchema.safeParse(e.target.value);
            if (chosen.success)
              void navigate({
                to: "/insights",
                search: (prev) => ({ ...prev, period: chosen.data }),
              });
          }}
        >
          {PERIODS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </InlineSelect>
      </div>
      {insights.isError && (
        <p role="alert" className="m-0 text-danger-text">
          Could not load insights.
        </p>
      )}
      {insights.data && (
        <>
          <FoundByCard rows={insights.data.foundBy} />
          <ServicesCard section={insights.data.services} />
        </>
      )}
    </div>
  );
}
