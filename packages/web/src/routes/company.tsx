import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import type { CandidateFacts, CompanyDetail } from "@willy/shared";
import { useEffect, useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { isHttpUrl, relativeTime } from "../format";
import { renderSignalValue, SIGNAL_LABELS } from "./signal-render";

const POLL_MS = 10_000;
const QUEUED_MS = 120_000;

export function ExternalLink({
  href,
  label,
  children,
}: {
  href: string;
  label?: string;
  children: string;
}) {
  if (!isHttpUrl(href)) return <>{children}</>;
  return (
    <a href={href} aria-label={label} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function factEntries(facts: CandidateFacts): [string, string][] {
  const { extra, ...rest } = facts;
  const plain = Object.entries(rest).map(([key, value]): [string, string] => [
    key,
    Array.isArray(value)
      ? value.join(", ")
      : typeof value === "boolean"
        ? value
          ? "yes"
          : "no"
        : String(value),
  ]);
  return [
    ...plain,
    ...Object.entries(extra ?? {}).map(([k, v]): [string, string] => [`extra.${k}`, v]),
  ];
}

function Facts({ facts }: { facts: CandidateFacts }) {
  const entries = factEntries(facts);
  if (entries.length === 0) return null;
  return (
    <dl className="facts">
      {entries.map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function CompanyView({ id }: { id: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [queued, setQueued] = useState<{ baseline: string | null } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const company = useQuery({
    queryKey: ["company", id],
    refetchInterval: queued ? POLL_MS : false,
    queryFn: async () => {
      const res = await client.companies[":id"].$get({ param: { id } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`request failed (${res.status})`);
      return (await res.json()) as CompanyDetail;
    },
  });
  const data = company.data;

  useEffect(() => {
    if (!queued) return;
    const timer = setTimeout(() => setQueued(null), QUEUED_MS);
    return () => clearTimeout(timer);
  }, [queued]);
  useEffect(() => {
    if (queued && data && data.lastEnrichedAt !== queued.baseline) setQueued(null);
  }, [queued, data]);

  const enrich = (baseline: string | null) =>
    guarded(async () => {
      setError(null);
      const res = await client.companies[":id"].enrich.$post({ param: { id } });
      if (!res.ok) return setError("Could not queue enrichment.");
      setQueued({ baseline });
      await queryClient.invalidateQueries({ queryKey: ["company", id] });
    }, setError);

  if (company.isError) return <p className="error">Could not load the company.</p>;
  if (data === null) return <p>Company not found</p>;
  if (!data) return null;
  const now = Date.now();

  return (
    <section>
      <h2>{data.name}</h2>
      <p>
        <ExternalLink href={`https://${data.domain}`}>{data.domain}</ExternalLink>
      </p>
      <p>
        First seen {relativeTime(data.firstSeenAt, now)}, last seen{" "}
        {relativeTime(data.lastSeenAt, now)}, last enriched{" "}
        {data.lastEnrichedAt ? relativeTime(data.lastEnrichedAt, now) : "not yet"}
      </p>
      <div className="row">
        <button type="button" onClick={() => enrich(data.lastEnrichedAt)}>
          Re-enrich now
        </button>
        {queued && <span className="notice">queued</span>}
      </div>
      {error && <p className="error">{error}</p>}

      <h3>Sources</h3>
      {data.sources.map((s) => (
        <div key={`${s.name}|${s.sourceUrl}`}>
          <h4>
            <ExternalLink href={s.sourceUrl}>{s.name}</ExternalLink>
          </h4>
          <Facts facts={s.facts} />
        </div>
      ))}

      <h3>Signals</h3>
      {data.signals.every((g) => g.signals.length === 0) && <p>No signals yet.</p>}
      {data.signals
        .filter((g) => g.signals.length > 0)
        .map((g) => (
          <section key={g.step} aria-label={`${g.step} signals`}>
            <h4>{g.step}</h4>
            <table>
              <tbody>
                {g.signals.map((s, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: signals can repeat
                  <tr key={`${i}|${s.type}|${s.url}`}>
                    <td>{SIGNAL_LABELS[s.type]}</td>
                    <td>
                      {renderSignalValue(s)}
                      {s.evidence && <small className="muted"> {s.evidence}</small>}
                    </td>
                    <td>
                      <span className={`badge ${s.strength}`}>{s.strength}</span>
                    </td>
                    <td>
                      <ExternalLink
                        href={s.url}
                        label={`evidence for ${SIGNAL_LABELS[s.type]}: ${renderSignalValue(s)}`}
                      >
                        {isHttpUrl(s.url) ? "evidence" : s.url}
                      </ExternalLink>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}

      <h3>Pages</h3>
      {data.pages.length === 0 ? (
        <p>No pages fetched.</p>
      ) : (
        <table>
          <tbody>
            {data.pages.map((p) => (
              <tr key={p.url}>
                <td>{p.kind}</td>
                <td>
                  <ExternalLink href={p.url}>{p.url}</ExternalLink>
                </td>
                <td>{relativeTime(p.fetchedAt, now)}</td>
                <td>{(p.chars / 1024).toFixed(1)}k chars</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

export function CompanyScreen() {
  const { id } = useParams({ from: "/companies/$id" });
  return <CompanyView key={id} id={id} />;
}

export { CompanyView };
