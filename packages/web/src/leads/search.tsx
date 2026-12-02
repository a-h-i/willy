import { Search } from "lucide-react";
import { useEffect, useState } from "react";

const DEBOUNCE_MS = 250;

/** A pill search box; `onChange` fires 250 ms after typing stops, at once when `value` is cleared from outside. */
export function SearchField({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  const [text, setText] = useState(value);

  useEffect(() => setText((now) => (now.trim() === value ? now : value)), [value]);
  useEffect(() => {
    if (text === value) return;
    const timer = setTimeout(() => onChange(text.trim()), DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [text, value, onChange]);

  return (
    <label className="flex h-10 min-w-0 flex-[0_1_320px] items-center gap-2 rounded-pill bg-sunken px-4 text-ink-muted inset-ring inset-ring-line-strong">
      <Search aria-hidden size={18} strokeWidth={1.75} />
      <span className="sr-only">Search leads</span>
      <input
        type="search"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Search leads, domains and entries"
        className="min-w-0 flex-1 border-0 bg-transparent text-body text-ink outline-none placeholder:text-ink-muted"
      />
    </label>
  );
}
