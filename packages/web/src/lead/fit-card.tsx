import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type CitedEvidence,
  type LeadReadiness,
  LIVE,
  type RuleHit,
  type ServiceReadiness,
} from "@willy/shared";
import { Gauge } from "lucide-react";
import { type ReactNode, useState } from "react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { isHttpUrl, shortDate } from "../format";
import { useLiveSubject } from "../live/subscriptions";
import { RunOnCompany } from "../pipelines/run-now";
import { usePipelines } from "../pipelines/use-runs";
import { EmptyState } from "../ui/empty-state";
import { Section } from "../ui/section";
import { Tabs } from "../ui/tabs";
import { TagChip } from "../ui/tag-chip";

function CitationChip({ finding }: { finding: CitedEvidence }) {
  const url = finding.url !== null && isHttpUrl(finding.url) ? finding.url : undefined;
  const host = url === undefined ? undefined : new URL(url).hostname;
  const name = [finding.kind, host, finding.flagged ? "flagged" : undefined]
    .filter(Boolean)
    .join(", ");
  return (
    <TagChip
      label={finding.kind}
      title={finding.quote ?? finding.title ?? undefined}
      href={url}
      tone={finding.flagged ? "flagged" : "plain"}
      name={name}
    />
  );
}

function Citations({ refs, byRef }: { refs: string[]; byRef: Map<string, CitedEvidence> }) {
  const found = [...new Set(refs)].flatMap((ref) => byRef.get(ref) ?? []);
  if (found.length === 0) return null;
  return (
    <span className="inline-flex flex-wrap gap-1">
      {found.map((finding) => (
        <CitationChip key={finding.ref} finding={finding} />
      ))}
    </span>
  );
}

const ruleEffect = (hit: RuleHit) =>
  hit.effect.kind === "points" ? `+${hit.effect.points} points` : "disqualifies";

/** Why a row is disqualified: the rule that disqualified it, else what the fit found. */
function disqualifiedReason(row: ServiceReadiness): string {
  const rule = row.detail.hits.find((h) => h.effect.kind === "disqualify");
  if (rule) return rule.label;
  return row.detail.fit?.disqualifiers.map((d) => d.text).join("; ") ?? "";
}

const targetKeyOrder = (a: string, b: string) => Number(a.slice(1)) - Number(b.slice(1));

function ListBlock({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul aria-label={label} className="m-0 flex list-none flex-col gap-2 p-0">
      {children}
    </ul>
  );
}

function ServiceFit({ row }: { row: ServiceReadiness }) {
  const byRef = new Map(row.evidence.map((e) => [e.ref, e]));
  const { fit, hits, pipeline } = row.detail;
  const targets = row.detail.service.targetSignals;
  const ratings = Object.entries(fit?.ratings ?? {}).sort(([a], [b]) => targetKeyOrder(a, b));
  const reason = disqualifiedReason(row);
  const flagged = row.evidence.some((e) => e.flagged);
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
        <span className="font-mono text-display">{row.score}</span>
        {row.disqualified && (
          <span className="text-danger-text">
            {reason ? `Disqualified: ${reason}` : "Disqualified"}
          </span>
        )}
        {flagged && <span className="text-caption text-flag-flagged">cites a flagged finding</span>}
      </div>
      {ratings.length > 0 && (
        <ListBlock label="Ratings">
          {ratings.map(([key, rating]) => (
            <li key={key} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>{targets[Number(key.slice(1)) - 1] ?? key}</span>
              <span className="text-label text-ink-muted">{rating.evidence}</span>
              <Citations refs={rating.citations} byRef={byRef} />
            </li>
          ))}
        </ListBlock>
      )}
      {fit && fit.rationale.length > 0 && (
        <ListBlock label="Rationale">
          {fit.rationale.map((claim, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: claims have no id and may repeat
            <li key={index} className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>{claim.text}</span>
              <Citations refs={claim.citations} byRef={byRef} />
            </li>
          ))}
        </ListBlock>
      )}
      {hits.length > 0 && (
        <ListBlock label="Rules">
          {hits.map((hit) => (
            <li key={hit.nodeId} className="flex flex-wrap items-baseline gap-x-3">
              <span>{hit.label}</span>
              <span className="text-label text-ink-muted">{ruleEffect(hit)}</span>
            </li>
          ))}
        </ListBlock>
      )}
      <p className="m-0 text-caption text-ink-muted">
        {`Evaluated ${shortDate(row.createdAt)} by ${pipeline.name} v${pipeline.version}`}
      </p>
    </div>
  );
}

function useReadiness(companyId: string) {
  const client = useClient();
  const queryClient = useQueryClient();
  useLiveSubject(LIVE.leads, (raw) => {
    const data = (raw as { data?: unknown } | undefined)?.data;
    if (data === null) {
      void queryClient.invalidateQueries({ queryKey: ["lead", companyId, "readiness"] });
    }
  });
  return useQuery({
    queryKey: ["lead", companyId, "readiness"],
    queryFn: async () => {
      const res = await client.leads[":companyId"].readiness.$get({ param: { companyId } });
      if (res.status === 404) return { services: [] } satisfies LeadReadiness;
      return unwrap<LeadReadiness>(res);
    },
  });
}

/** Runs the seeded fit pipeline on the company; absent when there is no such pipeline. */
function Refit({ companyId }: { companyId: string }) {
  const fit = usePipelines().data?.find((p) => p.seed === "fit");
  if (!fit) return null;
  return <RunOnCompany pipelineId={fit.id} companyId={companyId} label="Refit" />;
}

/** The lead's latest readiness per service: score, rating of each target signal, rationale, rule hits and the findings they cite. */
export function FitCard({ companyId }: { companyId: string }) {
  const readiness = useReadiness(companyId);
  const [picked, setPicked] = useState<string | undefined>();
  const rows = readiness.data?.services ?? [];
  const items = rows.map((row) => ({
    value: row.service.slug,
    label: row.service.name,
    content: <ServiceFit row={row} />,
  }));
  const value = items.some((i) => i.value === picked) ? picked : items[0]?.value;
  return (
    <Section title="Fit evaluation" action={<Refit companyId={companyId} />}>
      {readiness.isError && readiness.data === undefined && (
        <p className="m-0 text-danger-text">Could not load the fit evaluation.</p>
      )}
      {readiness.isSuccess && items.length === 0 && (
        <EmptyState
          icon={Gauge}
          title="No fit yet"
          hint="A fit appears here once the fit pipeline has run for this lead."
        />
      )}
      {items.length > 0 && (
        <Tabs label="Service" items={items} value={value} onValueChange={setPicked} />
      )}
    </Section>
  );
}
