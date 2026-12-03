import { useQueryClient } from "@tanstack/react-query";
import type { CompanyDetail, Signal } from "@willy/shared";
import { useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { shortDate } from "../format";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { ExternalLink } from "../ui/external-link";
import { providerLabel, renderSignalValue, SIGNAL_LABELS } from "./signal-render";

const CAPTION = "text-caption text-ink-muted";
const GROUP =
  "grid items-start gap-x-4 gap-y-2 border-line border-t pt-3 sm:grid-cols-[112px_minmax(0,1fr)]";
const LINK = "font-mono text-evidence text-status-contacted";

const relativePath = (url: string, domain: string) => {
  const { hostname, pathname, search } = new URL(url);
  const own = hostname.replace(/^www\./, "") === domain.replace(/^www\./, "");
  return (own ? "" : hostname) + pathname + search;
};

const pathless = (url: string) => url.replace(/^https?:\/\/(www\.)?/i, "").replace(/\/$/, "");

function LinkRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2">
      <span className={CAPTION}>{label}</span>
      {children}
    </div>
  );
}

function SignalChip({ signal: s }: { signal: Signal }) {
  const provider = providerLabel(s);
  return (
    <span className="inline-flex h-7 max-w-full items-center gap-2 rounded-pill bg-sunken px-3 font-mono text-evidence ring-1 ring-line ring-inset">
      <span className="shrink-0 text-ink-muted">{SIGNAL_LABELS[s.type]}</span>
      <span className="truncate">{renderSignalValue(s)}</span>
      {provider && (
        <>
          <span className="shrink-0 font-sans text-caption text-ink-muted">{provider}</span>
          <ExternalLink
            href={s.url}
            label={`Source of ${SIGNAL_LABELS[s.type]} ${renderSignalValue(s)}`}
          >
            source
          </ExternalLink>
        </>
      )}
      <time dateTime={s.observedAt} className="shrink-0 font-sans text-caption text-ink-muted">
        {shortDate(s.observedAt)}
      </time>
    </span>
  );
}

/** What enrichment found, by step, with the links it came from and a Re-enrich button. */
export function SignalsAndLinks({ company }: { company: CompanyDetail }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const groups = company.signals.filter((g) => g.signals.length > 0);
  const titles = new Map(
    company.signals
      .flatMap((g) => g.signals)
      .flatMap((s) =>
        s.type === "page" && s.value.title ? [[s.url, s.value.title] as const] : [],
      ),
  );
  const fetched = company.pages.filter((p) => p.kind !== "search");
  const searched = company.pages.filter((p) => p.kind === "search");
  const subdomains = company.signals
    .flatMap((g) => g.signals)
    .flatMap((s) => (s.type === "subdomain" ? [s.value.host] : []));

  const enrich = () =>
    guarded(async () => {
      setError(null);
      setNotice(null);
      const res = await client.companies[":id"].enrich.$post({ param: { id: company.id } });
      if (!res.ok) return setError("Could not queue enrichment.");
      setNotice("Enrichment queued");
      await queryClient.invalidateQueries({ queryKey: ["lead", company.id], exact: true });
    }, setError);

  return (
    <Card id="signals" aria-label="Signals and links" className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 className="m-0 text-title">Signals and links</h2>
        <div className="flex flex-wrap items-center gap-3">
          <span className={CAPTION}>everything enrichment found, by step</span>
          <Button size="sm" onClick={enrich}>
            Re-enrich
          </Button>
        </div>
      </div>
      {notice && <p className={`m-0 ${CAPTION}`}>{notice}</p>}
      {error && (
        <p role="alert" className="m-0 text-danger-text">
          {error}
        </p>
      )}
      {groups.length === 0 && <p className="m-0 text-ink-muted">No signals yet.</p>}
      {groups.map((g) => (
        <div key={g.step} className={GROUP}>
          <span className={`${CAPTION} leading-7`}>{g.step}</span>
          <div className="flex min-w-0 flex-wrap gap-2">
            {g.signals.map((s, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: signals can repeat
              <SignalChip key={i} signal={s} />
            ))}
          </div>
        </div>
      ))}
      <div className={GROUP}>
        <span className={`${CAPTION} leading-5`}>source links</span>
        <div className="flex min-w-0 flex-col gap-2">
          {company.sources.length > 0 && (
            <LinkRow label="source">
              {company.sources.map((s) => (
                <span key={`${s.name}${s.sourceUrl}`} className={LINK}>
                  <ExternalLink href={s.sourceUrl}>{s.name}</ExternalLink>
                </span>
              ))}
            </LinkRow>
          )}
          {subdomains.length > 0 && (
            <LinkRow label="subdomains">
              {subdomains.map((host) => (
                <span key={host} className={LINK}>
                  <ExternalLink href={`https://${host}/`}>{host}</ExternalLink>
                </span>
              ))}
            </LinkRow>
          )}
          {fetched.length > 0 && (
            <LinkRow label="fetched">
              {fetched.map((p) => (
                <span key={p.url} className={LINK}>
                  <ExternalLink href={p.url}>
                    {p.kind === "sitemap"
                      ? `${titles.get(p.url) ?? ""} ${relativePath(p.url, company.domain)}`.trim()
                      : pathless(p.url)}
                  </ExternalLink>
                </span>
              ))}
            </LinkRow>
          )}
          {searched.length > 0 && (
            <LinkRow label="search results">
              {searched.map((p) => (
                <span key={p.url} className={LINK}>
                  <ExternalLink href={p.url}>{pathless(p.url)}</ExternalLink>
                </span>
              ))}
            </LinkRow>
          )}
        </div>
      </div>
    </Card>
  );
}
