import { Tooltip } from "./tooltip";

const CHIP = "inline-flex h-6 items-center rounded-pill bg-sunken px-3 text-caption font-semibold";
const TONE = {
  plain: "text-ink",
  flagged: "border border-dashed border-flag-flagged text-flag-flagged",
};

/** A short label in a pill; with a title it is focusable and names its source on hover and focus, with an href it links out, named by `name`. */
export function TagChip({
  label,
  title,
  href,
  tone = "plain",
  name,
}: {
  label: string;
  title?: string;
  href?: string;
  tone?: keyof typeof TONE;
  name?: string;
}) {
  const className = `${CHIP} ${TONE[tone]}${href === undefined ? "" : " no-underline"}`;
  const chip =
    href === undefined ? (
      <span tabIndex={title === undefined ? undefined : 0} className={className}>
        {label}
        {tone === "flagged" && <span className="sr-only">, flagged</span>}
      </span>
    ) : (
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={name}
        className={className}
      >
        {label}
      </a>
    );
  return title === undefined ? chip : <Tooltip label={title}>{chip}</Tooltip>;
}
