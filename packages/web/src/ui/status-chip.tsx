import type { LeadStatus } from "@willy/shared";

/** A state as the lifecycle names it, lowercase. */
export const STATUS_WORDS: Record<LeadStatus, string> = {
  new: "new",
  ready: "ready",
  contacted: "contacted",
  replied: "replied",
  talking: "talking",
  won: "won",
  lost: "lost",
  cold: "cold",
  disqualified: "disqualified",
  do_not_contact: "do not contact",
};

/** The status token behind each state's fill. */
export const STATUS_FILL: Record<LeadStatus, string> = {
  new: "var(--status-new)",
  ready: "var(--status-ready)",
  contacted: "var(--status-contacted)",
  replied: "var(--status-replied)",
  talking: "var(--status-talking)",
  won: "var(--status-won)",
  lost: "var(--status-lost)",
  cold: "var(--status-cold)",
  disqualified: "var(--status-disqualified)",
  do_not_contact: "var(--status-do-not-contact)",
};

/** A colour for each state that stands out against the dark surfaces: the fill itself, or a lighter edge for the dark fills. */
export const STATUS_EDGE: Record<LeadStatus, string> = {
  ...STATUS_FILL,
  new: "var(--line-strong)",
  cold: "var(--status-cold-edge)",
  disqualified: "var(--status-disqualified-edge)",
  do_not_contact: "var(--status-do-not-contact-ink)",
};

/** The text colour that reads on each state's fill. */
export const STATUS_INK: Record<LeadStatus, string> = {
  new: "text-ink",
  ready: "text-on-pastel",
  contacted: "text-on-pastel",
  replied: "text-on-pastel",
  talking: "text-on-pastel",
  won: "text-on-pastel",
  lost: "text-on-pastel",
  cold: "text-ink",
  disqualified: "text-ink-muted",
  do_not_contact: "text-status-do-not-contact-ink",
};

const CHIP: Record<LeadStatus, string> = {
  new: "bg-status-new",
  ready: "bg-status-ready",
  contacted: "bg-status-contacted",
  replied: "bg-status-replied",
  talking: "bg-status-talking",
  won: "bg-status-won",
  lost: "bg-status-lost",
  cold: "bg-status-cold",
  disqualified: "bg-status-disqualified inset-ring inset-ring-line-strong",
  do_not_contact: "bg-status-do-not-contact",
};

/** A filled pill naming a lead's state; the word is always shown. */
export function StatusChip({ status }: { status: LeadStatus }) {
  return (
    <span
      className={`inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-pill px-3 text-caption font-semibold before:size-1.5 before:rounded-pill before:bg-current before:opacity-70 before:content-[''] ${CHIP[status]} ${STATUS_INK[status]}`}
    >
      {STATUS_WORDS[status]}
    </span>
  );
}
