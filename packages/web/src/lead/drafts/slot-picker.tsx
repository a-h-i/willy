import type { SlotView } from "@willy/shared";
import { ROLE_LABELS, twoDecimals } from "../../format";

export const slotKey = (s: SlotView) => `${s.service.slug}:${s.roleKind}`;

const STATE_LABELS = { missing: "Missing", current: "Current", outdated: "Outdated" } as const;

const stateLabel = (s: SlotView, suggested: boolean) =>
  suggested ? STATE_LABELS[s.state] : "No longer suggested";

/** Services in passing order, best fit first, each with its slots in the order given. */
function groupByService(slots: SlotView[]) {
  const groups = new Map<string, SlotView[]>();
  for (const s of slots) groups.set(s.service.slug, [...(groups.get(s.service.slug) ?? []), s]);
  return [...groups.values()].sort(
    (a, b) =>
      Number(b[0]?.service.passing) - Number(a[0]?.service.passing) ||
      (b[0]?.service.fitScore ?? -1) - (a[0]?.service.fitScore ?? -1),
  );
}

function Group({
  slots,
  suggested,
  selected,
  disabled,
  onSelect,
}: {
  slots: SlotView[];
  suggested: boolean;
  selected: string;
  disabled: boolean;
  onSelect: (key: string) => void;
}) {
  return (
    <>
      {groupByService(slots).map((group) => {
        const { service } = group[0] as SlotView;
        return (
          <li key={service.slug} className="flex flex-col gap-1">
            <h4 className="m-0 text-label text-ink">
              {service.name}
              {service.fitScore !== null && (
                <span className="ml-2 font-mono text-caption text-ink-muted">
                  fit {twoDecimals(service.fitScore)}
                </span>
              )}
              {!service.passing && (
                <span className="ml-2 text-caption text-ink-muted">not passing</span>
              )}
            </h4>
            <ul className="m-0 flex list-none flex-col gap-1 p-0">
              {group.map((s) => {
                const label = stateLabel(s, suggested);
                const who = s.addressee?.name ?? "no addressee";
                return (
                  <li key={slotKey(s)}>
                    <button
                      type="button"
                      aria-pressed={slotKey(s) === selected}
                      aria-label={`${service.name}: ${ROLE_LABELS[s.roleKind]}, ${s.addressee?.name ?? "no addressee"}, ${label}`}
                      disabled={disabled}
                      onClick={() => onSelect(slotKey(s))}
                      className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-md border-0 bg-transparent px-2 py-1.5 text-left font-sans text-body text-ink hover:bg-overlay disabled:cursor-not-allowed disabled:opacity-45 aria-pressed:bg-overlay"
                    >
                      <span className="min-w-0 truncate">
                        {ROLE_LABELS[s.roleKind]} · {who}
                      </span>
                      <span className="shrink-0 text-caption text-ink-muted">{label}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </li>
        );
      })}
    </>
  );
}

/** The suggested slots by service, then the ones no longer suggested. */
export function SlotPicker({
  suggested,
  noLonger,
  selected,
  disabled,
  onSelect,
}: {
  suggested: SlotView[];
  noLonger: SlotView[];
  selected: string;
  disabled: boolean;
  onSelect: (key: string) => void;
}) {
  return (
    <nav aria-label="Draft slots">
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        <Group
          slots={suggested}
          suggested
          selected={selected}
          disabled={disabled}
          onSelect={onSelect}
        />
        <Group
          slots={noLonger}
          suggested={false}
          selected={selected}
          disabled={disabled}
          onSelect={onSelect}
        />
      </ul>
    </nav>
  );
}
