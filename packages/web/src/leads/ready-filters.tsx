import * as RadixMenu from "@radix-ui/react-dropdown-menu";
import { useQuery } from "@tanstack/react-query";
import type { Service, SourceView } from "@willy/shared";
import { Check, Database, Funnel, type LucideIcon } from "lucide-react";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { Button } from "../ui/button";

const ITEM =
  "flex h-8 cursor-pointer items-center gap-2 rounded-sm px-3 text-label outline-none data-[highlighted]:bg-raised";

function useActiveServices() {
  const client = useClient();
  return useQuery({
    queryKey: ["services"],
    queryFn: async () => unwrap<Service[]>(await client.services.$get()),
    select: (all) => all.filter((s) => s.active).map((s) => ({ value: s.slug, name: s.name })),
  });
}

function useSources() {
  const client = useClient();
  return useQuery({
    queryKey: ["sources"],
    queryFn: async () => unwrap<SourceView[]>(await client.sources.$get()),
    select: (all) => all.map((s) => ({ value: s.id, name: s.name })),
  });
}

interface Option {
  value: string;
  name: string;
}

/** An icon button opening a menu of the active services; `selected` holds their slugs, empty for all. */
export function ServiceFilter(props: FilterProps) {
  const { data = [] } = useActiveServices();
  return <FilterMenu {...props} options={data} icon={Funnel} noun="service" all="All services" />;
}

/** An icon button opening a menu of the sources; `selected` holds their ids, empty for all. */
export function SourceFilter(props: FilterProps) {
  const { data = [] } = useSources();
  return <FilterMenu {...props} options={data} icon={Database} noun="source" all="All sources" />;
}

interface FilterProps {
  selected: string[];
  onChange: (values: string[]) => void;
}

function FilterMenu({
  selected,
  onChange,
  options,
  icon: Icon,
  noun,
  all,
}: FilterProps & { options: Option[]; icon: LucideIcon; noun: string; all: string }) {
  const named = selected.map((v) => options.find((o) => o.value === v)?.name ?? v);
  const active = selected.length > 0;
  const label = active ? `Filter by ${noun}: ${named.join(", ")}` : `Filter by ${noun}`;
  const toggle = (value: string) =>
    onChange(selected.includes(value) ? selected.filter((v) => v !== value) : [...selected, value]);
  return (
    <RadixMenu.Root>
      <RadixMenu.Trigger asChild>
        <Button
          variant={active ? "pill" : "ghost"}
          size="icon"
          aria-label={label}
          title={label}
          className="relative"
        >
          <Icon aria-hidden size={18} strokeWidth={1.75} />
          {active && (
            <span
              aria-hidden
              className="absolute -top-1 -right-1 inline-grid size-4 place-items-center rounded-pill bg-accent font-mono text-caption text-accent-ink"
            >
              {selected.length}
            </span>
          )}
        </Button>
      </RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content
          align="end"
          sideOffset={4}
          className="z-10 flex min-w-44 flex-col gap-0.5 rounded-md bg-overlay p-1 text-ink shadow-float"
        >
          <RadixMenu.CheckboxItem className={ITEM} checked={!active} onSelect={() => onChange([])}>
            <Mark checked={!active} />
            {all}
          </RadixMenu.CheckboxItem>
          <RadixMenu.Separator className="my-1 h-px bg-line" />
          {options.map((o) => (
            <RadixMenu.CheckboxItem
              key={o.value}
              className={ITEM}
              checked={selected.includes(o.value)}
              onSelect={(e) => {
                e.preventDefault();
                toggle(o.value);
              }}
            >
              <Mark checked={selected.includes(o.value)} />
              {o.name}
            </RadixMenu.CheckboxItem>
          ))}
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}

function Mark({ checked }: { checked: boolean }) {
  return (
    <span aria-hidden className="inline-grid size-4 place-items-center">
      {checked && <Check size={14} strokeWidth={2} />}
    </span>
  );
}
