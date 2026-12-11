import { useQuery } from "@tanstack/react-query";
import type { PipelineDoc } from "@willy/shared/engine";
import { Plus } from "lucide-react";
import { useClient } from "../../client-context";
import { servicesQuery } from "../../offer/services/changed-since";
import { Button } from "../../ui/button";
import type { Edge } from "./use-draft";

type Node = PipelineDoc["nodes"][number];

const FIT_DROP = 140;

const serviceOf = (node: Node) => (node.config as { service?: unknown } | null)?.service;

/** What adding a fit node for a service takes from the first fit node: its connectors and its edges, and where it goes. */
export function fitFor(doc: PipelineDoc, slug: string) {
  const fits = doc.nodes.filter((n) => n.type === "fit");
  const first = fits[0];
  const last = fits.at(-1);
  if (!first || !last) return null;
  const config = {
    service: slug,
    connectors: (first.config as { connectors?: unknown }).connectors,
  };
  const position = {
    x: last.position?.x ?? 0,
    y: (last.position?.y ?? 0) + FIT_DROP,
  };
  const edgesOf = (id: string): Edge[] =>
    doc.edges.flatMap((e) => [
      ...(e.to.node === first.id ? [{ from: e.from, to: { ...e.to, node: id } }] : []),
      ...(e.from.node === first.id ? [{ from: { ...e.from, node: id }, to: e.to }] : []),
    ]);
  return { config, position, edgesOf };
}

/** A line above the canvas for each active service no fit node covers, once the pipeline has a fit node. */
export function NotFitted({ doc, onAdd }: { doc: PipelineDoc; onAdd: (slug: string) => void }) {
  const client = useClient();
  const services = useQuery(servicesQuery(client));
  const fitted = new Set(doc.nodes.filter((n) => n.type === "fit").map(serviceOf));
  if (!doc.nodes.some((n) => n.type === "fit")) return null;
  const missing = (services.data ?? []).filter((s) => s.active && !fitted.has(s.slug));
  if (missing.length === 0) return null;
  return (
    <div className="nokey flex flex-wrap items-center gap-3 rounded-md bg-accent-soft px-4 py-2.5 text-body">
      <span>
        Not fitted: <strong>{missing.map((s) => s.name).join(", ")}</strong>
      </span>
      {missing.map((s) => (
        <Button key={s.slug} size="sm" variant="pill" onClick={() => onAdd(s.slug)}>
          <Plus aria-hidden size={14} /> Add fit node for {s.name}
        </Button>
      ))}
    </div>
  );
}
