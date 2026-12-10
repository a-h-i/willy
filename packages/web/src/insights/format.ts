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

/** Whether a base is under the sample size. */
export function tooFew(of: number): boolean {
  return of < MIN_SAMPLE;
}
