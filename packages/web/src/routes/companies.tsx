import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type CompanyList, type Signal, SignalTypeSchema, type SourceView } from "@willy/shared";
import { useEffect, useState } from "react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { relativeTime } from "../format";
import { SIGNAL_LABELS } from "./signal-render";

const SEARCH_DELAY_MS = 300;

export function CompaniesScreen() {
  const client = useClient();
  const [source, setSource] = useState("");
  const [signalType, setSignalType] = useState("");
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQ(search.trim()), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [search]);

  const sources = useQuery({
    queryKey: ["sources"],
    queryFn: async () => unwrap<SourceView[]>(await client.sources.$get()),
  });
  const companies = useInfiniteQuery({
    queryKey: ["companies", { source, signalType, q }],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: CompanyList) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) =>
      unwrap<CompanyList>(
        await client.companies.$get({
          query: {
            ...(source && { source }),
            ...(signalType && { signalType: signalType as Signal["type"] }),
            ...(q && { q }),
            ...(pageParam && { cursor: pageParam }),
          },
        }),
      ),
  });
  const rows = companies.data?.pages.flatMap((p) => p.items) ?? [];
  const filtered = source !== "" || signalType !== "" || q !== "";
  const now = Date.now();

  return (
    <section>
      <h2>Companies</h2>
      <div className="row">
        <label>
          Source
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">All sources</option>
            {sources.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Signal type
          <select value={signalType} onChange={(e) => setSignalType(e.target.value)}>
            <option value="">All signals</option>
            {SignalTypeSchema.options.map((t) => (
              <option key={t} value={t}>
                {SIGNAL_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Search
          <input
            type="search"
            value={search}
            placeholder="Name or domain"
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <button type="button" onClick={() => companies.refetch()}>
          Refresh
        </button>
      </div>
      {companies.isError && <p className="error">Could not load companies.</p>}
      {companies.isSuccess && rows.length === 0 && (
        <p>
          {filtered
            ? "No companies match these filters."
            : "No companies yet — enable a source on the Sources screen."}
        </p>
      )}
      {rows.length > 0 && (
        <table>
          <thead>
            <tr>
              <th>Domain</th>
              <th>Name</th>
              <th>Sources</th>
              <th>Signals</th>
              <th>Last enriched</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <td>
                  <Link to="/companies/$id" params={{ id: c.id }}>
                    {c.domain}
                  </Link>
                </td>
                <td>{c.name}</td>
                <td>{c.sources.join(", ")}</td>
                <td>{c.signalCount}</td>
                <td>{c.lastEnrichedAt ? relativeTime(c.lastEnrichedAt, now) : "not yet"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {companies.hasNextPage && (
        <div className="row">
          <button
            type="button"
            disabled={companies.isFetchingNextPage}
            onClick={() => companies.fetchNextPage()}
          >
            Load more
          </button>
        </div>
      )}
    </section>
  );
}
