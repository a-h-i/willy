import type { ReactNode } from "react";

/** A titled block: heading, optional caption, at most one action beside the heading. */
export function Section({
  title,
  caption,
  action,
  children,
}: {
  title: string;
  caption?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-col gap-1">
          <h2 className="m-0 text-title">{title}</h2>
          {caption && <p className="m-0 text-caption text-ink-muted">{caption}</p>}
        </div>
        {action}
      </header>
      {children}
    </section>
  );
}

/** A `sunken` well holding a list of row cards. */
export function ListWell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <ul
      aria-label={label}
      tabIndex={-1}
      className="m-0 flex list-none flex-col gap-3 outline-none rounded-lg bg-sunken p-3 [--field-radius:var(--radius-md)]"
    >
      {children}
    </ul>
  );
}
