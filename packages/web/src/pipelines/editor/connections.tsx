import type { PipelineDoc } from "@willy/shared/engine";
import { edgeIssue } from "@willy/shared/nodes";
import { Button } from "../../ui/button";
import { Select } from "../../ui/field";
import { portsOf } from "../canvas/ports";
import type { Edge } from "./use-draft";

/** A node's out ports with the nodes each reaches, a Remove per edge and a select of the nodes `edgeIssue` allows next. */
export function Connections({
  doc,
  nodeId,
  onConnect,
  onDisconnect,
}: {
  doc: PipelineDoc;
  nodeId: string;
  onConnect: (edge: Edge) => void;
  onDisconnect: (edge: Edge) => void;
}) {
  const node = doc.nodes.find((n) => n.id === nodeId);
  const outPorts = node ? portsOf(doc, node).outPorts : [];
  if (outPorts.length === 0) return null;
  return (
    <fieldset className="m-0 flex flex-col gap-3 border-0 border-t border-line p-0 pt-4">
      <legend className="pb-2 text-label">Connections</legend>
      {outPorts.map((port) => {
        const targets = doc.edges.filter((e) => e.from.node === nodeId && e.from.port === port);
        const candidates = doc.nodes.flatMap((n) =>
          portsOf(doc, n).inPorts.map((inPort) => ({
            id: n.id,
            inPort,
            multi: portsOf(doc, n).inPorts.length > 1,
            edge: { from: { node: nodeId, port }, to: { node: n.id, port: inPort } },
          })),
        );
        const allowed = candidates.filter((c) => edgeIssue(doc, c.edge) === null);
        return (
          <div key={port} className="flex flex-col gap-2">
            <span className="font-mono text-caption text-ink-muted">{port} →</span>
            {targets.map((e) => (
              <div
                key={`${e.to.node}.${e.to.port}`}
                className="flex items-center justify-between gap-2"
              >
                <span className="font-mono text-caption">{e.to.node}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${port} to ${e.to.node}`}
                  onClick={() => onDisconnect(e)}
                >
                  Remove
                </Button>
              </div>
            ))}
            <Select
              aria-label={`Connect ${port} to`}
              value=""
              onChange={(e) => {
                const chosen = allowed.find((c) => `${c.id}.${c.inPort}` === e.target.value);
                if (chosen) onConnect(chosen.edge);
              }}
            >
              <option value="" disabled>
                Connect to…
              </option>
              {allowed.map((c) => (
                <option key={`${c.id}.${c.inPort}`} value={`${c.id}.${c.inPort}`}>
                  {c.multi ? `${c.id} · ${c.inPort}` : c.id}
                </option>
              ))}
            </Select>
          </div>
        );
      })}
    </fieldset>
  );
}
