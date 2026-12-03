import { mkdirSync } from "node:fs";
import { parseArgs } from "node:util";

/** Parses the command line; `--out` and the `required` options must be given, and the out directory is created. */
export function parse(
  names: string[],
  required: string[],
): { out: string; values: Record<string, string | undefined> } {
  const options = Object.fromEntries(
    ["out", ...names].map((n) => [n, { type: "string" as const }]),
  );
  const values: Record<string, string | undefined> = parseArgs({ options, strict: true }).values;
  for (const name of ["out", ...required]) {
    if (!values[name]) throw new Error(`--${name} is required`);
  }
  const out = String(values.out);
  mkdirSync(out, { recursive: true });
  return { out, values };
}
