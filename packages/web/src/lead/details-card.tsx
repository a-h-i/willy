import type { LeadDetail } from "@willy/shared";
import { shortDate } from "../format";
import { ClampedText } from "../ui/clamped-text";
import { ExternalLink } from "../ui/external-link";
import { FolderCard } from "../ui/folder-card";

type Row = { label: string; value: string; mono?: boolean; href?: string };

function rowsOf(lead: LeadDetail): Row[] {
  const { company } = lead;
  const names = [...new Set(company.sources.map((s) => s.name))];
  const rows: (Row | false)[] = [
    { label: "Company", value: company.name },
    { label: "Website", value: company.domain, mono: true, href: `https://${company.domain}` },
    names.length > 0 && {
      label: "Found in",
      value: `${names.join(", ")} · ${shortDate(company.firstSeenAt)}`,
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
              {row.href ? (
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
