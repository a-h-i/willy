import type { ContactRole } from "@willy/shared";

/** "5m ago", "2h ago", "3d ago". */
export function relativeTime(iso: string, now: number) {
  const minutes = Math.max(0, Math.floor((now - Date.parse(iso)) / 60_000));
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / 1440)}d ago`;
}

/** True for absolute http(s) URLs, the only ones rendered as links. */
export const isHttpUrl = (url: string) => /^https?:\/\//i.test(url);

/** A number with at most two decimals, trailing zeros dropped. */
export const twoDecimals = (n: number) => String(Math.round(n * 100) / 100);

/** A day and month, "18 Nov". */
export const shortDate = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** A day, month and time, "1 Dec, 10:42". */
export const entryTime = (iso: string) =>
  new Date(iso).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

/** The first letters of the first and last word of a name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = [words[0], words.length > 1 ? words.at(-1) : undefined];
  return letters
    .map((word) => (word ? [...word][0] : ""))
    .join("")
    .toUpperCase();
}

/** A file size in KiB or MiB, "214 KiB", "1.2 MiB". */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = Math.round(bytes / 1024);
  if (kb < 1024) return `${kb} KiB`;
  return `${Math.round((bytes / 1_048_576) * 10) / 10} MiB`;
}

/** A whole number with a space between thousands, "4 000". */
export const spacedThousands = (n: number) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

/** The words for a contact's role kinds. */
export const ROLE_LABELS: Record<ContactRole, string> = {
  founder: "Founder",
  executive: "Executive",
  technical: "Technical",
  sales: "Sales",
  product: "Product",
  other: "Other",
};
