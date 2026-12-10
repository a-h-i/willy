import type { LeadDetail } from "@willy/shared";
import { shortDate } from "../format";
import { ClampedText } from "../ui/clamped-text";
import { ExternalLink } from "../ui/external-link";
import { FolderCard } from "../ui/folder-card";

type Source = { name: string; url: string };
type Row = { label: string; value: string; mono?: boolean; href?: string; sources?: Source[] };

function rowsOf(lead: LeadDetail): Row[] {
  const { company } = lead;
  const byName = new Map<string, Source>();
  for (const s of company.sources)
    if (!byName.has(s.name)) byName.set(s.name, { name: s.name, url: s.sourceUrl });
  const sources = [...byName.values()];
  const rows: (Row | false)[] = [
    { label: "Company", value: company.name },
    { label: "Website", value: company.domain, mono: true, href: `https://${company.domain}` },
    sources.length > 0 && {
      label: "Found in",
      value: shortDate(company.firstSeenAt),
      sources,
    },
  ];
  return rows.filter((r) => r !== false);
}

/** What the sources know about the company, toned by the lead's status. */
export function DetailsCard({ lead }: { lead: LeadDetail }) {
  return (
    <FolderCard tab="Details" tone={lead.status}>
      <dl className="m-0 grid gap-3">
        {rowsOf(lead).map((row) => (
          <div key={row.label}>
            <dt className="text-caption opacity-75">{row.label}</dt>
            <dd className="m-0 font-medium">
              {row.sources ? (
                <span>
                  {row.sources.map((s, i) => (
                    <span key={s.name}>
                      {i > 0 && ", "}
                      <ExternalLink href={s.url}>{s.name}</ExternalLink>
                    </span>
                  ))}
                  {` · ${row.value}`}
                </span>
              ) : row.href ? (
                <span className={row.mono ? "font-mono text-evidence" : ""}>
                  <ExternalLink href={row.href}>{row.value}</ExternalLink>
                </span>
              ) : (
                <ClampedText
                  label={row.label}
                  text={row.value}
                  className={row.mono ? "font-mono text-evidence" : ""}
                />
              )}
            </dd>
          </div>
        ))}
      </dl>
    </FolderCard>
  );
}
