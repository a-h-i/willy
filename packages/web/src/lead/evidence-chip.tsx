import * as Collapsible from "@radix-ui/react-collapsible";
import type { CitationView } from "@willy/shared";
import { isHttpUrl, shortDate } from "../format";
import { Button } from "../ui/button";
import { ExternalLink } from "../ui/external-link";
import { renderSignalValue, SIGNAL_LABELS } from "./signal-render";

type Parts = {
  key: string;
  value: string;
  raw: string | undefined;
  url: string;
  date: string;
  dateWord: string;
  flagKey: string | null;
  flagged: boolean;
  gone: boolean;
  flagName: string;
};

function pathOf(url: string) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

function partsOf(label: string, c: CitationView): Parts {
  if (c.source === "page") {
    return {
      key: `${label} ${c.kind}`,
      value: pathOf(c.url),
      raw: c.excerpt,
      url: c.url,
      date: c.fetchedAt,
      dateWord: "fetched",
      flagKey: null,
      flagged: false,
      gone: false,
      flagName: "",
    };
  }
  const value = renderSignalValue(c.signal);
  return {
    key: `${label} ${SIGNAL_LABELS[c.signal.type]}`.trim(),
    value,
    raw: c.signal.evidence,
    url: c.signal.url,
    date: c.firstSeenAt,
    dateWord: "first seen",
    flagKey: c.key,
    flagged: c.flagged,
    gone: c.seen === "no_longer_seen",
    flagName: `Flag ${SIGNAL_LABELS[c.signal.type]} ${value} as wrong`,
  };
}

const sourceText = (url: string) => url.replace(/^https?:\/\//i, "");

/** A cited signal or page: its label and value in mono, opening to the raw evidence, source, date and a wrong? flag. */
export function EvidenceChip({
  id,
  label,
  citation,
  open,
  onOpenChange,
  onFlag,
}: {
  id: string;
  label: string;
  citation: CitationView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onFlag: (key: string, flagged: boolean) => void;
}) {
  const p = partsOf(label, citation);
  const { flagKey } = p;
  return (
    <Collapsible.Root
      id={id}
      open={open}
      onOpenChange={onOpenChange}
      className="max-w-full scroll-mt-6"
    >
      <Collapsible.Trigger
        className={`inline-flex h-7 max-w-full cursor-pointer items-center gap-2 rounded-pill border-0 bg-sunken px-3 font-mono text-evidence text-ink ring-1 ring-line ring-inset transition-shadow duration-160 ease-out hover:ring-line-strong data-[state=open]:ring-status-replied ${p.flagged ? "line-through" : ""}`}
      >
        <span className="shrink-0 text-ink-muted">{p.key}</span>
        <span className="truncate">{p.value}</span>
        {p.flagged && <span className="sr-only">flagged</span>}
        {p.gone && (
          <span className="shrink-0 font-sans text-caption text-ink-muted">no longer seen</span>
        )}
      </Collapsible.Trigger>
      <Collapsible.Content className="mt-2 flex max-w-lg flex-col gap-2 rounded-md bg-sunken px-4 py-3">
        {p.raw && (
          <code className="whitespace-pre-wrap break-words font-mono text-evidence">{p.raw}</code>
        )}
        <div className="flex flex-wrap items-center gap-3">
          {isHttpUrl(p.url) ? (
            <span className="font-mono text-caption text-status-contacted">
              <ExternalLink href={p.url}>{sourceText(p.url)}</ExternalLink>
            </span>
          ) : (
            <span className="font-mono text-evidence text-ink-muted">{p.url}</span>
          )}
          <span className="text-caption text-ink-muted">
            {p.dateWord} {shortDate(p.date)}
          </span>
          {flagKey !== null && (
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              aria-pressed={p.flagged}
              aria-label={p.flagName}
              onClick={() => onFlag(flagKey, !p.flagged)}
            >
              wrong?
            </Button>
          )}
        </div>
      </Collapsible.Content>
    </Collapsible.Root>
  );
}
