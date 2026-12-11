import { useQuery } from "@tanstack/react-query";
import type { LeadCard, LeadCardPage } from "@willy/shared";
import { useState } from "react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { SearchField } from "../leads/search";
import { Button } from "../ui/button";

/** The companies of every board list that match a search, by name. */
function useCompanySearch(q: string) {
  const client = useClient();
  return useQuery({
    queryKey: ["company-search", q],
    enabled: q !== "",
    queryFn: async () => {
      const pages = await Promise.all([
        client.leads.ready.$get({ query: { q } }),
        client.leads.contacted.$get({ query: { q } }),
        client.leads["in-talks"].$get({ query: { q } }),
        client.leads.older.$get({ query: { q, include: "disqualified,fitting" } }),
      ]);
      const found = new Map<string, LeadCard>();
      for (const res of pages) {
        for (const card of (await unwrap<LeadCardPage>(res)).items) found.set(card.companyId, card);
      }
      return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
  });
}

/** A search over the companies willy holds; picking one calls `onPick` with its id. */
export function CompanyPicker({ onPick }: { onPick: (companyId: string) => void }) {
  const [q, setQ] = useState("");
  const found = useCompanySearch(q);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex">
        <SearchField value={q} onChange={setQ} />
      </div>
      {found.isError && <p className="m-0 text-danger-text">Could not search the companies.</p>}
      {found.data?.length === 0 && <p className="m-0 text-ink-muted">No company matches.</p>}
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {found.data?.map((card) => (
          <li key={card.companyId}>
            <Button className="w-full justify-between" onClick={() => onPick(card.companyId)}>
              <span>{card.name}</span>
              <span className="text-caption text-ink-muted">{card.domain}</span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
