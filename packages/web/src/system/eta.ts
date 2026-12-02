/** A time left as words: "about 40 min left". */
export function etaText(seconds: number | null): string {
  if (seconds === null) return "no estimate yet";
  if (seconds < 90) return "about a minute left";
  const exact = Math.round(seconds / 60);
  const minutes = exact > 10 ? Math.round(exact / 5) * 5 : exact;
  if (seconds < 3600 && minutes < 60) return `about ${minutes} min left`;
  const rest = minutes % 60;
  const hours = Math.floor(minutes / 60);
  return rest === 0 ? `about ${hours} h left` : `about ${hours} h ${rest} min left`;
}
