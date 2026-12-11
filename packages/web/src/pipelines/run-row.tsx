import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { RunDetail, RunEvidence, RunView } from "@willy/shared/engine";
import { useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";
import { isHttpUrl, relativeTime } from "../format";
import { Button, buttonClass } from "../ui/button";
import { ClampedText } from "../ui/clamped-text";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { ExternalLink } from "../ui/external-link";
import { RowCard } from "../ui/row-card";
import { RunStateChip } from "../ui/run-state-chip";
import { useRun } from "./use-runs";

const STARTED_BY = {
  click: "started by a person",
  cron: "started on a schedule",
  subscribe: "started by another pipeline",
} as const;

const STOPPABLE = new Set<RunView["state"]>(["queued", "waiting", "running"]);

type DetailNode = RunDetail["nodes"][number];

function duration(node: DetailNode): string | null {
  if (!node.startedAt || !node.finishedAt) return null;
  const seconds = Math.max(
    0,
    Math.round((Date.parse(node.finishedAt) - Date.parse(node.startedAt)) / 1000),
  );
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

function nodeFacts(node: DetailNode): string[] {
  const usage = node.usage;
  const tokens = usage && [
    usage.inputTokens !== undefined && `${usage.inputTokens} in`,
    usage.outputTokens !== undefined && `${usage.outputTokens} out`,
    usage.seconds !== undefined && `${usage.seconds}s billed`,
  ];
  const admitted = node.admitted;
  return [
    node.ports.length > 0 ? `took ${node.ports.join(", ")}` : null,
    node.attempts !== null
      ? `${node.attempts} ${node.attempts === 1 ? "attempt" : "attempts"}`
      : null,
    node.connector,
    tokens ? tokens.filter(Boolean).join(" · ") : null,
    duration(node),
    admitted
      ? `${admitted.created} new · ${admitted.blocklisted} blocklisted · ${admitted.known} known`
      : null,
  ].filter((fact): fact is string => Boolean(fact));
}

function Evidence({ item, runCompanyId }: { item: RunEvidence; runCompanyId: string | undefined }) {
  return (
    <li className="flex flex-col gap-1 rounded-md bg-sunken p-3">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-mono text-evidence font-medium">{item.kind}</span>
        {item.entity.id !== runCompanyId && (
          <span className="text-caption text-ink-muted">{item.entity.name}</span>
        )}
      </div>
      <ClampedText
        label={`${item.kind} value`}
        text={JSON.stringify(item.value)}
        className="font-mono text-evidence"
      />
      {item.source.quote && (
        <ClampedText
          label={`${item.kind} quote`}
          text={item.source.quote}
          className="text-ink-muted"
        />
      )}
      <span className="min-w-0 break-all text-caption text-ink-muted">
        {isHttpUrl(item.source.url) ? (
          <ExternalLink href={item.source.url}>{item.source.url}</ExternalLink>
        ) : (
          item.source.url
        )}
      </span>
    </li>
  );
}

const VIA = { dashboard: "in the dashboard", mcp: "over MCP" } as const;

function Decision({ decision }: { decision: NonNullable<DetailNode["decision"]> }) {
  const verb = decision.decision === "approve" ? "approved" : "rejected";
  return (
    <>
      <p className="m-0 text-caption text-ink-muted">
        {`${verb} by ${decision.by ?? "an unknown user"} ${VIA[decision.via]} ${relativeTime(decision.at, Date.now())}`}
      </p>
      {decision.note && <p className="m-0 text-ink">{decision.note}</p>}
    </>
  );
}

function NodeResult({
  node,
  runCompanyId,
}: {
  node: DetailNode;
  runCompanyId: string | undefined;
}) {
  const facts = nodeFacts(node);
  return (
    <li className="flex flex-col gap-2 border-t border-line pt-3 first:border-t-0 first:pt-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="font-mono text-evidence font-medium">{node.nodeId}</span>
        <RunStateChip state={node.waitReason || node.state === "held" ? "waiting" : node.state} />
        {facts.map((fact) => (
          <span key={fact} className="text-caption text-ink-muted">
            {fact}
          </span>
        ))}
      </div>
      {node.waitReason && <p className="m-0 text-caption text-ink-muted">{node.waitReason}</p>}
      {node.question && <p className="m-0 text-ink">{node.question}</p>}
      {node.decision && <Decision decision={node.decision} />}
      {node.error && <p className="m-0 text-caption text-danger-text">{node.error}</p>}
      {node.evidence.length > 0 && (
        <ul className="m-0 flex list-none flex-col gap-2 p-0">
          {node.evidence.map((item) => (
            <Evidence key={item.id} item={item} runCompanyId={runCompanyId} />
          ))}
        </ul>
      )}
      {node.evidence.length < node.evidenceCount && (
        <span className="text-caption text-ink-muted">
          {`showing ${node.evidence.length} of ${node.evidenceCount}`}
        </span>
      )}
    </li>
  );
}

function RunNodes({ run }: { run: RunView }) {
  const detail = useRun(run.id, true);
  if (detail.isError) return <p className="m-0 text-danger-text">Could not load the run.</p>;
  if (!detail.data) return null;
  return (
    <ol aria-label="Nodes" className="m-0 flex list-none flex-col gap-3 p-0">
      {detail.data.nodes.map((node) => (
        <NodeResult key={node.nodeId} node={node} runCompanyId={run.entity?.id} />
      ))}
    </ol>
  );
}

/** A run in a list: pipeline or company, what started it, its state, why it waits or stopped and what a held node asks; expands into its nodes' results, with Stop while it is in flight and a link to Approvals while a node is held. */
export function RunRow({ run, show }: { run: RunView; show: "pipeline" | "company" }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pipelineLabel = `${run.pipelineName} v${run.version}`;
  const label = show === "pipeline" ? pipelineLabel : (run.entity?.name ?? "no company");
  const name =
    show === "company" && run.entity ? (
      <Link to="/leads/$id" params={{ id: run.entity.id }} className="text-ink hover:underline">
        {run.entity.name}
      </Link>
    ) : (
      label
    );
  const why = run.reason ?? run.nodes.find((n) => n.waitReason)?.waitReason ?? null;
  const heldNode = run.nodes.find((n) => n.state === "held");
  const question = heldNode?.question ?? null;

  const stop = () =>
    guarded(async () => {
      setError(null);
      const res = await client.runs[":id"].stop.$post({ param: { id: run.id } });
      if (res.status === 409) setError("This run already finished.");
      else if (!res.ok) setError("Could not stop the run.");
      await queryClient.invalidateQueries({ queryKey: ["runs"] });
      await queryClient.invalidateQueries({ queryKey: ["pipelines"] });
    }, setError);

  return (
    <>
      <RowCard
        name={name}
        label={label}
        chips={
          <>
            <RunStateChip state={run.state} />
            {error && (
              <span role="status" className="text-caption text-danger-text">
                {error}
              </span>
            )}
          </>
        }
        facts={[
          ...(show === "company" ? [`${pipelineLabel}`] : []),
          run.startedBy ? `started by ${run.startedBy.name}` : STARTED_BY[run.trigger],
          ...(why ? [why] : []),
          ...(question ? [question] : []),
          relativeTime(run.createdAt, Date.now()),
        ]}
        actions={
          <>
            {question && (
              <Link
                to="/approvals"
                search={{ run: run.id, node: heldNode?.nodeId }}
                aria-label={`Decide ${label} in Approvals`}
                className={buttonClass("default", "sm")}
              >
                Decide in Approvals
              </Link>
            )}
            {STOPPABLE.has(run.state) && (
              <Button size="sm" aria-label={`Stop ${label}`} onClick={() => setConfirming(true)}>
                Stop
              </Button>
            )}
          </>
        }
        open={open}
        onOpenChange={setOpen}
        toggleLabel="Details"
        openLabel="Hide"
      >
        <RunNodes run={run} />
      </RowCard>
      <ConfirmDialog
        title="Stop this run?"
        description="Its queued steps are cancelled and it cannot be resumed."
        confirmLabel="Stop run"
        danger
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={stop}
      />
    </>
  );
}
