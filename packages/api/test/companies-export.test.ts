import { beforeEach, describe, expect, test } from "bun:test";
import { checkManualEntries, csvManualRows } from "@willy/shared/manual";
import { exportCompanies } from "../src/cli/companies-export";
import type { Db } from "../src/db/client";
import { companies } from "../src/db/schema";
import { resetDb, testDb } from "./helpers";

let db: Db;

beforeEach(async () => {
  db = await testDb();
  await resetDb(db);
  await db.insert(companies).values([
    { domain: "zeta.io", name: 'Zeta "Z" Labs' },
    { domain: "acme.io", name: "Acme, Inc." },
    { domain: "beta.de", name: "beta.de" },
    { domain: "gamma.co.uk", name: "Gamma\nLtd" },
    { domain: "delta.dev", name: "Delta" },
  ]);
});

describe("exporting companies", () => {
  test("writes name,domain CSV in domain order with RFC 4180 quoting and CRLF line ends", async () => {
    const { csv, rows } = await exportCompanies(db);
    expect(rows).toBe(5);
    expect(csv).toBe(
      [
        "name,domain",
        '"Acme, Inc.",acme.io',
        "beta.de,beta.de",
        "Delta,delta.dev",
        '"Gamma\nLtd",gamma.co.uk',
        '"Zeta ""Z"" Labs",zeta.io',
        "",
      ].join("\r\n"),
    );
  });

  test("the Manual bulk add's reader takes back every domain with its name", async () => {
    const { csv } = await exportCompanies(db);
    const named: [string, string][] = [
      ["acme.io", "Acme, Inc."],
      ["beta.de", "beta.de"],
      ["delta.dev", "Delta"],
      ["gamma.co.uk", "Gamma\nLtd"],
      ["zeta.io", 'Zeta "Z" Labs'],
    ];
    expect(checkManualEntries(csvManualRows(csv))).toEqual({
      entries: named.map(([domain, name]) => ({ input: domain, domain, name })),
      duplicates: 0,
    });
  });
});
