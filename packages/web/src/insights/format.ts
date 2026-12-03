import { MIN_SAMPLE } from "@willy/shared";

const DASH = "—";

/** `47%` rounded to an integer, a dash over a base of 0. */
export function percent(n: number, of: number): string {
  return of === 0 ? DASH : `${Math.round((100 * n) / of)}%`;
}

/** `2.1 d` under 10 days, `34 d` from 10, a dash for no median; the switch follows the rounding. */
export function days(d: number | null): string {
  if (d === null) return DASH;
  const tenth = Math.round(d * 10) / 10;
  return tenth >= 10 ? `${Math.round(d)} d` : `${tenth.toFixed(1)} d`;
}

/** `+9 pts`, `−4 pts`, `0 pts`; sign and tone come from the rounded value. */
export function points(p: number | null): { text: string; tone: "up" | "down" | "flat" } {
  if (p === null) return { text: DASH, tone: "flat" };
  const rounded = Math.round(p);
  if (rounded === 0) return { text: "0 pts", tone: "flat" };
  const unit = Math.abs(rounded) === 1 ? "pt" : "pts";
  return rounded > 0
    ? { text: `+${rounded} ${unit}`, tone: "up" }
    : { text: `−${-rounded} ${unit}`, tone: "down" };
}

/** Whether a base is under the sample size. */
export function tooFew(of: number): boolean {
  return of < MIN_SAMPLE;
}
