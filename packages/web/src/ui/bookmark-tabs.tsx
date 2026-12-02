import * as RadixTabs from "@radix-ui/react-tabs";
import type { ReactNode } from "react";

export interface BookmarkTab {
  value: string;
  label: string;
  content: ReactNode;
}

/** A raised panel under `header`, with its tablist hanging below as bookmarks; only the selected panel is mounted, and `open` false shows the header alone. */
export function BookmarkTabs({
  label,
  header,
  open,
  items,
  value,
  onValueChange,
}: {
  label: string;
  header: ReactNode;
  open: boolean;
  items: BookmarkTab[];
  value: string;
  onValueChange: (value: string) => void;
}) {
  return (
    <RadixTabs.Root value={value} onValueChange={onValueChange} className="flex flex-col">
      <div
        data-open={open}
        className="rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised shadow-raised [--field-radius:max(4px,calc(var(--radius-lg)-var(--space-3)-var(--space-4)))] data-[open=true]:rounded-bl-none"
      >
        {header}
        {open &&
          items.map((item) => (
            <RadixTabs.Content
              key={item.value}
              value={item.value}
              className="border-t border-line outline-none"
            >
              {item.content}
            </RadixTabs.Content>
          ))}
      </div>
      {open && (
        <RadixTabs.List aria-label={label} className="flex gap-1">
          {items.map((item) => (
            <RadixTabs.Trigger
              key={item.value}
              value={item.value}
              className="relative h-10 cursor-pointer whitespace-nowrap rounded-b-md border-0 bg-sunken px-6 text-label text-ink-muted transition-colors duration-160 ease-out hover:text-ink data-[state=active]:bg-raised data-[state=active]:text-ink data-[state=active]:shadow-raised data-[state=active]:before:absolute data-[state=active]:before:inset-x-3 data-[state=active]:before:top-0 data-[state=active]:before:h-0.5 data-[state=active]:before:rounded-pill data-[state=active]:before:bg-accent"
            >
              {item.label}
            </RadixTabs.Trigger>
          ))}
        </RadixTabs.List>
      )}
    </RadixTabs.Root>
  );
}
