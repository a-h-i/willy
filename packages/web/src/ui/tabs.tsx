import * as RadixTabs from "@radix-ui/react-tabs";
import { type ReactNode, useEffect, useRef, useState } from "react";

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
  value,
  onValueChange,
}: {
  label: string;
  items: TabItem[];
  defaultValue?: string;
  value?: string;
  onValueChange?: (value: string) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const [own, setOwn] = useState(defaultValue);
  const active = value ?? own;

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the active tab changes
  useEffect(() => {
    const strip = list.current;
    const tab = strip?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    if (!strip || !tab) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const left = tab.offsetLeft - (strip.clientWidth - tab.offsetWidth) / 2;
    strip.scrollTo({ left: Math.max(0, left), behavior: reduced ? "auto" : "smooth" });
  }, [active]);

  return (
    <RadixTabs.Root
      value={active}
      onValueChange={(next) => {
        setOwn(next);
        onValueChange?.(next);
      }}
      className="flex flex-col gap-6"
    >
      <RadixTabs.List
        ref={list}
        aria-label={label}
        className="relative inline-flex max-w-full gap-1 self-start overflow-x-auto scroll-hidden rounded-pill bg-sunken p-1"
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
