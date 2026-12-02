import type { LeadStatus } from "@willy/shared";
import { type CSSProperties, type ReactNode, useId } from "react";
import { STATUS_FILL, STATUS_INK } from "./status-chip";

/** A folder-tab card; with a tone it takes that state's colour. */
export function FolderCard({
  tab,
  tone,
  children,
}: {
  tab: ReactNode;
  tone?: LeadStatus;
  children: ReactNode;
}) {
  const id = useId();
  const style = { "--tab-bg": tone ? STATUS_FILL[tone] : "var(--raised)" } as CSSProperties;
  return (
    <section
      aria-labelledby={id}
      className={`folder ${tone ? STATUS_INK[tone] : "text-ink"}`}
      style={style}
    >
      <h3 id={id} className="folder-tab m-0">
        {tab}
      </h3>
      <div className="folder-body">{children}</div>
    </section>
  );
}
