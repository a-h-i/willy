import { useEffect, useRef } from "react";

/** After a row is deleted, focuses the next row's toggle, else the previous, else the list. */
export function useDeleteFocus(rows: { id: string }[] | undefined) {
  const wrapper = useRef<HTMLDivElement>(null);
  const pending = useRef<{ id: string; index: number } | null>(null);
  useEffect(() => {
    const target = pending.current;
    if (!target || !rows || rows.some((row) => row.id === target.id)) return;
    pending.current = null;
    const list = wrapper.current?.querySelector("ul");
    const items = list ? [...list.children] : [];
    const row = items[Math.min(target.index, items.length - 1)];
    const toggle = row?.querySelector<HTMLElement>("[data-row-toggle]");
    (toggle ?? list)?.focus();
  });
  return {
    wrapper,
    /** Call before the refetch that drops the row. */
    deleted: (id: string) => {
      pending.current = { id, index: rows?.findIndex((row) => row.id === id) ?? -1 };
    },
  };
}
