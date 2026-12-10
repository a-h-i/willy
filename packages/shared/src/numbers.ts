import { z } from "zod";

/** A number (a whole number when `whole`) within `min` and `max`, with one message for every way to miss. */
export function numberBetween(min: number, max: number, { whole = false } = {}) {
  const range = `${min.toLocaleString("en")} to ${max.toLocaleString("en")}`;
  const error = `Use a ${whole ? "whole number" : "number"} from ${range}`;
  const base = z.number({ error });
  return (whole ? base.int({ error }) : base).min(min, { error }).max(max, { error });
}

/** A count with thousands separators, as English writes it. */
export const formatCount = (n: number) => n.toLocaleString("en");
