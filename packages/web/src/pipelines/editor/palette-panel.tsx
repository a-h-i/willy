import type { OfferedCapability } from "@willy/shared";
import { NODE_TYPES } from "@willy/shared/nodes";
import {
  Clock,
  Download,
  Filter,
  Gauge,
  GitBranch,
  Hand,
  ListOrdered,
  LogOut,
  type LucideIcon,
  Play,
  Radio,
  Rss,
  Scale,
  Sparkles,
  Stamp,
  Target,
  Users,
  Wrench,
} from "lucide-react";
import { relativeTime } from "../../format";
import { PALETTE_GROUPS, TYPE_HELP } from "./palette";

const ICONS: Record<string, LucideIcon> = {
  click: Play,
  cron: Clock,
  subscribe: Rss,
  source: Download,
  manual: Hand,
  intake: Filter,
  tool: Wrench,
  llm: Sparkles,
  fit: Target,
  branch: GitBranch,
  rule: Scale,
  rank: ListOrdered,
  approval: Stamp,
  readiness: Gauge,
  broadcast: Radio,
  leader_contacts: Users,
  output: LogOut,
};

const ITEM =
  "flex w-full cursor-pointer items-center gap-3 rounded-sm border-0 bg-transparent px-2 py-1.5 text-left text-body text-ink hover:bg-overlay";
const HEADING = "m-0 px-2 text-caption font-semibold uppercase tracking-wide text-ink-faint";

function offerLine(offer: OfferedCapability, now: number) {
  return offer.live
    ? "offered now"
    : `offline · last offered ${relativeTime(offer.lastOfferedAt, now)}`;
}

const MUTED = "m-0 px-2 text-caption text-ink-muted";

/** The node types to add, then the tools and models workers offer (`undefined` while loading, `null` when they could not load); a click or Enter adds the node at the centre of the canvas. */
export function PalettePanel({
  offers,
  onAdd,
}: {
  offers: OfferedCapability[] | null | undefined;
  onAdd: (type: string, config?: unknown) => void;
}) {
  const now = Date.now();
  const tools = (offers ?? []).filter((o) => o.kind === "tool" && o.tool);
  const models = (offers ?? []).filter((o) => o.kind === "connector");
  const empty = (line: string) => Array.isArray(offers) && <p className={MUTED}>{line}</p>;
  return (
    <nav
      aria-label="Palette"
      className="nokey flex max-h-[720px] w-60 shrink-0 flex-col gap-5 overflow-y-auto rounded-lg bg-raised p-4 shadow-raised"
    >
      <p className="m-0 text-caption text-ink-muted">Press Enter or click to add a node.</p>
      {PALETTE_GROUPS.map(({ group, types }) => (
        <div key={group} className="flex flex-col gap-1">
          <h3 className={HEADING}>{group}</h3>
          {types.map((type) => {
            const Icon = ICONS[type] ?? Wrench;
            return (
              <button
                key={type}
                type="button"
                className={ITEM}
                title={TYPE_HELP[type]}
                onClick={() => onAdd(type)}
              >
                <Icon aria-hidden size={16} className="text-ink-muted" />
                {NODE_TYPES.get(type)?.label ?? type}
              </button>
            );
          })}
        </div>
      ))}
      <div className="flex flex-col gap-1 border-t border-line pt-4">
        <h3 className={HEADING}>Tools workers offer</h3>
        {offers === null && (
          <p className="m-0 px-2 text-caption text-danger-text">
            Could not load what workers offer.
          </p>
        )}
        {tools.length === 0 && empty("No worker has offered a tool yet.")}
        {tools.map((offer) => (
          <button
            key={offer.capability}
            type="button"
            className={ITEM}
            title={offer.tool?.description}
            onClick={() => onAdd("tool", { tool: offer.tool?.name, input: {} })}
          >
            <Wrench aria-hidden size={16} className="shrink-0 text-ink-muted" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate font-mono text-caption">{offer.tool?.name}</span>
              <span className="line-clamp-2 text-caption text-ink-muted">
                {offer.tool?.description}
              </span>
              <span className="text-caption text-ink-muted">
                {offerLine(offer, now)}
                {offer.tool?.sideEffect ? " · side effect" : ""}
              </span>
            </span>
          </button>
        ))}
      </div>
      <div className="flex flex-col gap-1 border-t border-line pt-4">
        <h3 className={HEADING}>Models workers offer</h3>
        {models.length === 0 && empty("No worker has offered a model yet.")}
        {models.map((offer) => (
          <div key={offer.capability} className="flex flex-col px-2 py-1">
            <span className="break-all font-mono text-caption" title={offer.capability}>
              {offer.capability}
            </span>
            <span className="text-caption text-ink-muted">{offerLine(offer, now)}</span>
          </div>
        ))}
      </div>
    </nav>
  );
}
