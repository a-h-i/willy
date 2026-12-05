import * as Collapsible from "@radix-ui/react-collapsible";
import {
  type CitationView,
  citationLabels,
  type FitSnapshotView,
  type FitTrigger,
  fitVerdict,
  type LeadDetail,
  type LeadFit,
  ratingCounts,
} from "@willy/shared";
import { ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { entryTime, shortDate, twoDecimals } from "../format";
import { Button } from "../ui/button";
import { NotResearchedTag } from "../ui/flag";
import { EvidenceChip } from "./evidence-chip";
import { IndustryChips } from "./industry-chips";
import { openKey, RuleMatches, SUBHEAD } from "./rule-matches";
import { useFitHistory } from "./use-fit-history";

type Flag = (key: string, flagged: boolean) => void;

export interface Reveal {
  open: (slug: string, id: string, fitId: string) => void;
}

/** What every card shares: which chips are open, the flag action and the way to open a cited chip. */
export interface CardState {
  openChips: Set<string>;
  setChipOpen: (id: string, open: boolean) => void;
  onFlag: Flag;
  reveal: Reveal;
}

const TRIGGER_LABELS: Record<FitTrigger, string> = {
  first: "first fit",
  evidence_changed: "evidence changed",
  service_activated: "service activated",
  rules_changed: "rules changed",
  requalified: "re-qualified",
  prompt_changed: "new prompt",
  refreshed: "prospects refresh",
  signal_flagged: "signal flagged",
  signal_unflagged: "flag removed",
  grandfathered: "from before fit history",
};

export const keyOf = (c: CitationView) => (c.source === "page" ? `page:${c.url}` : c.key);

export function labelsOf(fit: FitSnapshotView) {
  return citationLabels(
    [...fit.rationale, ...fit.disqualifiers, ...(fit.ratings ?? [])].map((s) => ({
      citationKeys: s.citations.map(keyOf),
    })),
  );
}

const chipId = (slug: string, label: string) => `ev-${slug}-${label}`;

/** The id of the chip a cited label opens. */
export const chipIdOf = chipId;

/** Each citation's chip is listed once, under the first claim or disqualifier that cites it. */
function chipsByOwner(fit: FitSnapshotView) {
  const seen = new Set<string>();
  const own = (citations: CitationView[]) =>
    citations.filter((c) => !seen.has(keyOf(c)) && seen.add(keyOf(c)));
  const claims = fit.rationale
    .filter((s) => s.citations.length > 0)
    .map((s) => ({ text: s.text, chips: own(s.citations) }));
  const disqualifiers = fit.disqualifiers.map((d) => ({ ...d, chips: own(d.citations) }));
  const targets = own((fit.ratings ?? []).flatMap((r) => r.citations));
  return { claims, disqualifiers, targets };
}

const SHOWN_CITATIONS = 5;

const UNRESEARCHED = { waiting: true, failed: true, skipped: true };

/** A target's citation labels as links: the first few, the rest behind a "+N more" toggle. */
function RatingCitations({
  citations,
  slug,
  fitId,
  labels,
  reveal,
}: {
  citations: CitationView[];
  slug: string;
  fitId: string;
  labels: Map<string, string>;
  reveal: Reveal;
}) {
  const [open, setOpen] = useState(false);
  const link = (c: CitationView) => {
    const label = labels.get(keyOf(c));
    if (!label) return null;
    const id = chipId(slug, label);
    return (
      <a
        key={id}
        href={`#${id}`}
        onClick={(e) => {
          e.preventDefault();
          reveal.open(slug, id, fitId);
        }}
        className="ml-1 font-mono text-caption font-medium text-status-replied no-underline hover:underline"
      >
        [{label}]
      </a>
    );
  };
  const rest = citations.slice(SHOWN_CITATIONS);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="inline">
      {citations.slice(0, SHOWN_CITATIONS).map(link)}
      <Collapsible.Content className="inline">{rest.map(link)}</Collapsible.Content>
      {rest.length > 0 && (
        <Collapsible.Trigger className="ml-2 cursor-pointer border-0 bg-transparent p-0 font-sans text-caption font-medium text-status-replied hover:underline">
          {open ? "show fewer" : `+${rest.length} more`}
        </Collapsible.Trigger>
      )}
    </Collapsible.Root>
  );
}

function pastCaption(fit: FitSnapshotView) {
  if (fit.disqualifiers.some((d) => d.counts)) return "LLM disqualified";
  if (fit.rules?.passed === false) return "rules failed";
  return "past fit";
}

function citationSummary(fit: FitSnapshotView) {
  if (fit.citationsTotal === 0) return "no citations";
  return `${fit.citationsHeld} of ${fit.citationsTotal} citations hold`;
}

function ChipsFor({
  slug,
  fitId,
  citations,
  labels,
  openChips,
  setChipOpen,
  onFlag,
}: {
  slug: string;
  fitId: string;
  citations: CitationView[];
  labels: Map<string, string>;
  openChips: Set<string>;
  setChipOpen: (id: string, open: boolean) => void;
  onFlag?: Flag;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      {citations.flatMap((c) => {
        const key = keyOf(c);
        const label = labels.get(key);
        if (!label) return [];
        const id = chipId(slug, label);
        return [
          <EvidenceChip
            key={key}
            id={id}
            label={label}
            citation={c}
            open={openChips.has(openKey(fitId, id))}
            onOpenChange={(o) => setChipOpen(openKey(fitId, id), o)}
            onFlag={onFlag}
          />,
        ];
      })}
    </div>
  );
}

function Rationale({
  fit,
  slug,
  labels,
  reveal,
}: {
  fit: FitSnapshotView;
  slug: string;
  labels: Map<string, string>;
  reveal: Reveal;
}) {
  return (
    <p className="m-0">
      {fit.rationale.map((s, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
        <span key={i}>
          {i > 0 && " "}
          {s.text}
          {s.uncited && <span className="ml-1 text-caption text-ink-muted">uncited</span>}
          {s.citations.map((c) => {
            const label = labels.get(keyOf(c));
            if (!label) return null;
            const id = chipId(slug, label);
            return (
              <a
                key={id}
                href={`#${id}`}
                onClick={(e) => {
                  e.preventDefault();
                  reveal.open(slug, id, fit.id);
                }}
                className="ml-1 font-mono text-caption font-medium text-status-replied no-underline hover:underline"
              >
                [{label}]
              </a>
            );
          })}
        </span>
      ))}
    </p>
  );
}

interface ItemProps {
  id?: string;
  name: string;
  badge: number;
  caption: string;
  tag?: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}

/** An accordion item: the service, its score badge and caption in the trigger, the body below. */
export function Item({ id, name, badge, caption, tag, open, onOpenChange, children }: ItemProps) {
  return (
    <Collapsible.Root
      id={id}
      open={open}
      onOpenChange={onOpenChange}
      className="overflow-hidden rounded-lg bg-raised"
    >
      <h3 className="m-0">
        <Collapsible.Trigger className="group flex w-full cursor-pointer items-center gap-3 border-0 bg-transparent px-6 py-4 text-left font-sans text-heading text-ink transition-colors duration-160 ease-out hover:bg-overlay">
          <span>{name}</span>
          <span className="inline-grid h-5 min-w-7 place-items-center rounded-pill bg-accent px-1.5 font-mono text-caption font-medium text-accent-ink">
            {twoDecimals(badge)}
          </span>
          <span className="text-caption font-medium text-ink-muted">{caption}</span>
          {tag}
          <ChevronDown
            aria-hidden
            size={20}
            strokeWidth={1.75}
            className="ml-auto shrink-0 text-ink-muted transition-transform duration-200 ease-out group-data-[state=open]:rotate-180"
          />
        </Collapsible.Trigger>
      </h3>
      <Collapsible.Content className="flex flex-col gap-3 px-6 pb-6">
        {children}
      </Collapsible.Content>
    </Collapsible.Root>
  );
}

function Position({
  history,
  fit,
}: {
  history: ReturnType<typeof useFitHistory>;
  fit: FitSnapshotView;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button
        size="sm"
        variant="pill"
        aria-label="Older fit"
        disabled={history.atOldest}
        onClick={history.older}
      >
        Older
      </Button>
      <Button
        size="sm"
        variant="pill"
        aria-label="Newer fit"
        disabled={history.atLatest}
        onClick={history.newer}
      >
        Newer
      </Button>
      <span aria-live="polite" className="text-caption text-ink-muted">
        {history.index + 1} of {history.total} · {entryTime(fit.createdAt)}
      </span>
      <span className="text-caption font-medium text-ink">{TRIGGER_LABELS[fit.trigger]}</span>
      {fit.contactedAt.map((at) => (
        <span
          key={at}
          className="inline-flex h-6 items-center rounded-pill bg-sunken px-3 text-caption text-ink ring-1 ring-line ring-inset"
        >
          current when contacted · {shortDate(at)}
        </span>
      ))}
      {history.newFit && (
        <Button size="sm" variant="pill" onClick={history.toLatest}>
          New fit
        </Button>
      )}
    </div>
  );
}

/** One service's card: the fit shown, from its own snapshot, with arrows through the service's fits. */
export function FitCard({
  lead,
  service,
  open,
  onOpenChange,
  state,
}: {
  lead: LeadDetail;
  service: LeadFit;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: CardState;
}) {
  const slug = service.serviceSlug;
  const history = useFitHistory(lead.company.id, slug, service.latest, service.total, open);
  const { fit } = history;
  const current = history.atLatest;
  const labels = labelsOf(fit);
  const { claims, disqualifiers, targets } = chipsByOwner(fit);
  const onFlag = current ? state.onFlag : undefined;
  const chips = {
    slug,
    fitId: fit.id,
    labels,
    openChips: state.openChips,
    setChipOpen: state.setChipOpen,
    onFlag,
  };

  return (
    <Item
      id={`fit-${slug}`}
      name={service.serviceName}
      badge={fit.score}
      caption={
        current
          ? fitVerdict(fit, service.rulesPass, service.ranks, lead.qualifyCutoff)
          : pastCaption(fit)
      }
      tag={fit.research.state in UNRESEARCHED ? <NotResearchedTag /> : undefined}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Position history={history} fit={fit} />
      <p className="m-0 text-caption text-ink-muted">
        {citationSummary(fit)}
        {fit.adjustedScore !== fit.score && ` · adjusted ${twoDecimals(fit.adjustedScore)}`}
        {` · ${fit.model} · prompt ${fit.promptVersion} ${fit.promptHash}`}
      </p>
      {fit.ratings && fit.ratings.length > 0 && (
        <p className="m-0 text-caption text-ink-muted">
          {ratingCounts(fit.ratings.map((r) => r.evidence))}
        </p>
      )}
      {fit.industries.length > 0 && <IndustryChips industries={fit.industries} />}
      <Rationale fit={fit} slug={slug} labels={labels} reveal={state.reveal} />
      {fit.ratings && fit.ratings.length > 0 && (
        <>
          <h4 id={`targets-${slug}`} className={SUBHEAD}>
            Targets
          </h4>
          <ul aria-labelledby={`targets-${slug}`} className="m-0 flex list-none flex-col gap-2 p-0">
            {fit.ratings.map((r, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: targets can repeat
              <li key={i}>
                {r.target} — {r.evidence}
                <RatingCitations
                  citations={r.citations}
                  slug={slug}
                  fitId={fit.id}
                  labels={labels}
                  reveal={state.reveal}
                />
              </li>
            ))}
          </ul>
          {targets.length > 0 && <ChipsFor citations={targets} {...chips} />}
        </>
      )}
      {claims.length > 0 && (
        <>
          <h4 className={SUBHEAD}>Claims</h4>
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {claims.map((s, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
              <li key={i} className="flex flex-col gap-2 border-line border-t pt-3">
                <span>{s.text}</span>
                <ChipsFor citations={s.chips} {...chips} />
              </li>
            ))}
          </ul>
        </>
      )}
      {disqualifiers.length > 0 && (
        <>
          <h4 className={SUBHEAD}>Disqualifiers</h4>
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {disqualifiers.map((d, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: sentences can repeat
              <li key={i} className="flex flex-col gap-2 border-line border-t pt-3">
                <span>
                  {d.text}
                  {!d.counts && (
                    <span className="ml-2 text-caption text-ink-muted">not counted</span>
                  )}
                </span>
                <ChipsFor citations={d.chips} {...chips} />
              </li>
            ))}
          </ul>
        </>
      )}
      {fit.rules ? (
        <RuleMatches
          result={fit.rules}
          slug={slug}
          fitId={fit.id}
          openChips={state.openChips}
          setChipOpen={state.setChipOpen}
          onFlag={onFlag}
        />
      ) : (
        <p className="m-0 text-caption text-ink-muted">rules score {twoDecimals(fit.ruleScore)}</p>
      )}
    </Item>
  );
}
