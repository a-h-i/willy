import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

/** What a place holds when it is empty, and the way on. */
export function EmptyState({
  icon: Icon,
  title,
  hint,
  action,
  heading: Heading = "h3",
}: {
  icon: LucideIcon;
  title: string;
  hint?: ReactNode;
  action?: ReactNode;
  heading?: "h1" | "h2" | "h3";
}) {
  return (
    <div className="flex flex-col items-start gap-3">
      <Icon aria-hidden size={24} strokeWidth={1.75} className="text-ink-muted" />
      <Heading className="m-0 text-pretty text-heading">{title}</Heading>
      {hint && <p className="m-0 text-pretty text-ink-muted">{hint}</p>}
      {action}
    </div>
  );
}
