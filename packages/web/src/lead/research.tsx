import { type LeadResearchView, TRAIT_MENU } from "@willy/shared";
import { isHttpUrl, shortDate } from "../format";
import { FolderCard } from "../ui/folder-card";

type Done = Extract<LeadResearchView, { state: "done" }>;

const DAY = 86_400_000;

function expiry(iso: string) {
  const days = Math.ceil((Date.parse(iso) - Date.now()) / DAY);
  if (days <= 0) return "expired";
  return `expires in ${days} ${days === 1 ? "day" : "days"}`;
}

function stateLine(research: Exclude<LeadResearchView, { state: "done" | "none" }>) {
  if (research.state === "failed") return `Research failed: ${research.reason}`;
  if (research.state === "skipped" && research.reason === "disqualified")
    return "Not researched: every service disqualified";
  return "Research waiting for a worker";
}

function Ref({ n, sources }: { n: number; sources: Done["sources"] }) {
  const url = sources.find((s) => s.n === n)?.url;
  const label = `w${n}`;
  if (!url || !isHttpUrl(url))
    return <span className="font-mono text-caption text-ink-muted">{label}</span>;
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      className="font-mono text-caption font-medium text-status-replied no-underline hover:underline"
    >
      {label}
    </a>
  );
}

function Brief({ research }: { research: Done }) {
  return (
    <>
      <p className="m-0 text-caption text-ink-muted">
        {research.model} · researched {shortDate(research.researchedAt)} ·{" "}
        {expiry(research.expiresAt)}
      </p>
      <p dir="auto" className="m-0 whitespace-pre-line break-words">
        {research.brief}
      </p>
      {research.sources.length > 0 && (
        <ol className="m-0 flex list-none flex-col gap-1 p-0">
          {research.sources.map((s) => (
            <li key={s.n} className="flex flex-wrap items-baseline gap-2">
              <Ref n={s.n} sources={research.sources} />
              <span dir="auto" className="min-w-0 break-words">
                {s.title}
              </span>
            </li>
          ))}
        </ol>
      )}
      {research.traits.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-3 p-0">
          {research.traits.map((t) => (
            <li key={t.trait} className="flex flex-col gap-1 border-line border-t pt-3">
              <span className="flex flex-wrap items-baseline gap-2">
                <span className="font-medium">{TRAIT_MENU[t.trait].label}</span>
                <span className="font-mono text-evidence">{t.answer}</span>
                {t.sources.map((n) => (
                  <Ref key={n} n={n} sources={research.sources} />
                ))}
              </span>
              <span dir="auto" className="break-words text-ink-muted">
                {t.reason}
              </span>
            </li>
          ))}
        </ul>
      )}
      {research.traitsMissing && (
        <p className="m-0 text-caption text-ink-muted">No traits were read from this brief.</p>
      )}
    </>
  );
}

/** A lead's research: the brief with its numbered sources and traits, or a line saying why there is none; nothing when research is off. */
export function ResearchPanel({ research }: { research: LeadResearchView }) {
  if (research.state === "none") return null;
  return (
    <FolderCard tab="Research">
      {research.state === "done" ? (
        <div className="flex flex-col gap-3">
          <Brief research={research} />
        </div>
      ) : (
        <p className="m-0 text-ink-muted">{stateLine(research)}</p>
      )}
    </FolderCard>
  );
}
