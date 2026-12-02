import * as RadixTabs from "@radix-ui/react-tabs";
import type { ReactNode } from "react";

export interface TabItem {
  value: string;
  label: string;
  content: ReactNode;
}

/** Pill tabs; only the selected panel is mounted. */
export function Tabs({
  label,
  items,
  defaultValue = items[0]?.value,
}: {
  label: string;
  items: TabItem[];
  defaultValue?: string;
}) {
  return (
    <RadixTabs.Root defaultValue={defaultValue} className="flex flex-col gap-6">
      <RadixTabs.List
        aria-label={label}
        className="inline-flex max-w-full gap-1 self-start overflow-x-auto rounded-pill bg-sunken p-1"
      >
        {items.map((item) => (
          <RadixTabs.Trigger
            key={item.value}
            value={item.value}
            className="h-9 cursor-pointer whitespace-nowrap rounded-pill px-4 text-label text-ink-muted transition-colors duration-160 ease-out hover:text-ink data-[state=active]:bg-overlay data-[state=active]:text-ink"
          >
            {item.label}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
      {items.map((item) => (
        <RadixTabs.Content key={item.value} value={item.value} className="rounded-sm">
          {item.content}
        </RadixTabs.Content>
      ))}
    </RadixTabs.Root>
  );
}
