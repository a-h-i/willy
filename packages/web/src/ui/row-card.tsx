import * as Collapsible from "@radix-ui/react-collapsible";
import type { ReactNode } from "react";
import { Button } from "./button";

/** A raised row in a list well: name, facts, chips and actions that wrap, and an in-place form when open; `label` names the toggle when `name` is not text. */
export function RowCard({
  name,
  facts,
  chips,
  actions,
  open = false,
  onOpenChange,
  toggleLabel = "Edit",
  openLabel = "Close",
  label,
  children,
}: {
  name: ReactNode;
  facts?: ReactNode[];
  chips?: ReactNode;
  actions?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  toggleLabel?: string;
  openLabel?: string;
  label?: string;
  children?: ReactNode;
}) {
  return (
    <Collapsible.Root open={open} onOpenChange={onOpenChange} asChild>
      <li className="rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised p-4 shadow-raised [--field-radius:max(4px,calc(var(--radius-lg)-var(--space-3)-var(--space-4)))]">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-1 basis-60 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="min-w-0 break-words text-heading">{name}</span>
              {chips}
            </div>
            {facts && facts.length > 0 && (
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-caption text-ink-muted">
                {facts.map((fact, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: facts are a fixed ordered list
                  <span key={i} className="min-w-0 break-words">
                    {fact}
                  </span>
                ))}
              </div>
            )}
          </div>
          {(children || actions) && (
            <div className="flex flex-wrap items-center gap-2">
              {actions}
              {children && (
                <Collapsible.Trigger asChild>
                  <Button
                    size="sm"
                    data-row-toggle=""
                    aria-label={
                      typeof name === "string" || label
                        ? `${open ? openLabel : toggleLabel} ${label ?? name}`
                        : undefined
                    }
                  >
                    {open ? openLabel : toggleLabel}
                  </Button>
                </Collapsible.Trigger>
              )}
            </div>
          )}
        </div>
        {children && (
          <Collapsible.Content className="collapse-content overflow-hidden">
            <div className="pt-4">{children}</div>
          </Collapsible.Content>
        )}
      </li>
    </Collapsible.Root>
  );
}
