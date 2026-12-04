/** The text cut to at most `max` UTF-16 units without splitting a surrogate pair. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** The text cut to at most `max` units at its last space, or at `max` when it has none. */
export function cutAtSpace(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = truncate(text, max);
  const space = head.lastIndexOf(" ");
  return (space > 0 ? head.slice(0, space) : head).trimEnd();
}
