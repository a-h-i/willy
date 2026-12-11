import type { SlotView } from "@willy/shared";
import { ROLE_LABELS } from "../../format";

export const slotKey = (s: SlotView) => `${s.service.slug}:${s.roleKind}`;

const STATE_LABELS = { missing: "Missing", current: "Current", outdated: "Outdated" } as const;

/** Services in the order their first slot comes, each with its slots in the order given. */
function groupByService(slots: SlotView[]) {
  const groups = new Map<string, SlotView[]>();
  for (const s of slots) groups.set(s.service.slug, [...(groups.get(s.service.slug) ?? []), s]);
  return [...groups.values()];
}

/** The slots by service, each with its role, addressee and state. */
export function SlotPicker({
  slots,
  selected,
  disabled,
  onSelect,
}: {
  slots: SlotView[];
  selected: string;
  disabled: boolean;
  onSelect: (key: string) => void;
}) {
  return (
    <nav aria-label="Draft slots">
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {groupByService(slots).map((group) => {
          const { service } = group[0] as SlotView;
          return (
            <li key={service.slug} className="flex flex-col gap-1">
              <h4 className="m-0 text-label text-ink">{service.name}</h4>
              <ul className="m-0 flex list-none flex-col gap-1 p-0">
                {group.map((s) => {
                  const label = STATE_LABELS[s.state];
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
      </ul>
    </nav>
  );
}
