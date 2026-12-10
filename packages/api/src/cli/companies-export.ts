import { writeFile } from "node:fs/promises";
import { asc } from "drizzle-orm";
import { loadConfig } from "../config";
import { createDb, type Db } from "../db/client";
import { companies } from "../db/schema";

/** A CSV field, quoted when it holds a comma, a double quote or a line break (RFC 4180). */
const field = (value: string) =>
  /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;

/** Every company as `name,domain` CSV in domain order, read in a read-only transaction. */
export async function exportCompanies(db: Db): Promise<{ csv: string; rows: number }> {
  const rows = await db.transaction(
    (tx) =>
      tx
        .select({ name: companies.name, domain: companies.domain })
        .from(companies)
        .orderBy(asc(companies.domain)),
    { accessMode: "read only" },
  );
  const lines = ["name,domain", ...rows.map((r) => `${field(r.name)},${field(r.domain)}`)];
  return { csv: `${lines.join("\r\n")}\r\n`, rows: rows.length };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const out = args[args.indexOf("--out") + 1];
  if (!args.includes("--out") || !out || out.startsWith("--")) {
    console.error("usage: bun run companies:export -- --out <file.csv>");
    process.exit(1);
  }
  const db = createDb(loadConfig().databaseUrl);
  const { csv, rows } = await exportCompanies(db);
  await writeFile(out, csv);
  console.log(`${rows} companies written to ${out}`);
  process.exit(0);
}
