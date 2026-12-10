import { describe, expect, test } from "bun:test";
import {
  AddManualBatchSchema,
  AddManualCompanySchema,
  checkManualEntries,
  csvManualRows,
  MAX_MANUAL_BATCH,
  MAX_MANUAL_ENTRY,
  ManualRunInputSchema,
  splitManualEntries,
} from "../src/manual";

const NO_DOMAIN = "Enter a domain, such as example.com.";
const NO_COMPANY_DOMAIN = "That site hosts many companies' pages; enter the company's own domain.";

describe("ManualDomainSchema normalises the way intake does", () => {
  test.each([
    ["https://www.Example.com/about?x=1", "example.com"],
    ["EXAMPLE.com", "example.com"],
    ["shop.example.co.uk", "example.co.uk"],
  ])("%s becomes %s", (input, domain) => {
    expect(AddManualCompanySchema.parse({ domain: input })).toEqual({ domain });
  });

  test.each([
    ["github.com", NO_COMPANY_DOMAIN],
    ["10.0.0.1", NO_DOMAIN],
    ["  ", NO_DOMAIN],
  ])("%p is refused under the field", (input, message) => {
    const parsed = AddManualCompanySchema.safeParse({ domain: input });
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => ({ path: i.path, message: i.message }))).toEqual([
      { path: ["domain"], message },
    ]);
  });
});

describe("splitting a pasted list", () => {
  test("lines, commas, spaces, tabs and semicolons all separate entries", () => {
    expect(splitManualEntries("a.io\nb.io, c.io;d.io  e.io\tf.io\r\n\n https://g.io/x ,")).toEqual([
      "a.io",
      "b.io",
      "c.io",
      "d.io",
      "e.io",
      "f.io",
      "https://g.io/x",
    ]);
  });
});

describe("reading a CSV file", () => {
  const inputs = (csv: string) => csvManualRows(csv).map((r) => r.input);

  test("takes the first column that holds domains or URLs and drops its header", () => {
    const csv = 'Name,Website,Other\n"Acme, Inc",https://acme.io/about,x.io\nBeta,beta.dev,y.io\n';
    expect(inputs(csv)).toEqual(["https://acme.io/about", "beta.dev"]);
  });

  test("a semicolon CSV with quoted cells reads the same way", () => {
    const csv = 'Firma;Web\n"Gamma ""GmbH""";gamma.de\nDelta;delta.at';
    expect(inputs(csv)).toEqual(["gamma.de", "delta.at"]);
  });

  test("takes the column with the most domains when some names look like domains", () => {
    const csv = "Beta GmbH,beta.de\nacme.io,acme.io\nGamma Ltd,gamma.co.uk\n";
    expect(inputs(csv)).toEqual(["beta.de", "acme.io", "gamma.co.uk"]);
  });

  test("without a domain column it takes the first column", () => {
    expect(inputs("Acme,1\nBeta,2")).toEqual(["Acme", "Beta"]);
  });

  test("rows carry the name from a header column called name or company, in any case", () => {
    const csv = 'Website,COMPANY\nhttps://acme.io,"Acme, Inc"\nbeta.dev,\n';
    expect(csvManualRows(csv)).toEqual([
      { input: "https://acme.io", name: "Acme, Inc" },
      { input: "beta.dev" },
    ]);
    expect(csvManualRows("name,domain\nGamma,gamma.de")).toEqual([
      { input: "gamma.de", name: "Gamma" },
    ]);
  });

  test("rows carry no name without such a header", () => {
    expect(csvManualRows("Firma;Web\nGamma;gamma.de")).toEqual([{ input: "gamma.de" }]);
    expect(csvManualRows("acme.io,Acme\nbeta.dev,Beta")).toEqual([
      { input: "acme.io" },
      { input: "beta.dev" },
    ]);
  });
});

describe("checking a batch", () => {
  test("each entry is normalised, invalid ones say why, duplicates collapse to one", () => {
    expect(
      checkManualEntries([
        "https://www.acme.io/a",
        "ACME.io",
        "github.com",
        "nope",
        "beta.dev",
        "nope",
      ]),
    ).toEqual({
      entries: [
        { input: "https://www.acme.io/a", domain: "acme.io" },
        { input: "github.com", error: NO_COMPANY_DOMAIN },
        { input: "nope", error: NO_DOMAIN },
        { input: "beta.dev", domain: "beta.dev" },
      ],
      duplicates: 2,
    });
  });

  test("an entry may carry a name, kept from the first entry of its domain", () => {
    expect(
      checkManualEntries([
        { input: "acme.io", name: "Acme" },
        { input: "www.acme.io", name: "Other" },
        "beta.dev",
        { input: "nope", name: "Nope" },
      ]),
    ).toEqual({
      entries: [
        { input: "acme.io", domain: "acme.io", name: "Acme" },
        { input: "beta.dev", domain: "beta.dev" },
        { input: "nope", error: NO_DOMAIN },
      ],
      duplicates: 1,
    });
  });

  test("an entry's name is trimmed, 1 to 200 characters, without NUL", () => {
    const parsed = AddManualBatchSchema.parse({ entries: [{ input: "acme.io", name: " Acme " }] });
    expect(parsed.entries).toEqual([{ input: "acme.io", name: "Acme" }]);
    const paths = (name: string) =>
      AddManualBatchSchema.safeParse({ entries: [{ input: "acme.io", name }] }).error?.issues.map(
        (i) => i.path.join("."),
      );
    expect(paths("  ")).toEqual(["entries.0.name"]);
    expect(paths("x".repeat(201))).toEqual(["entries.0.name"]);
    expect(paths("A\u0000B")).toEqual(["entries.0.name"]);
    const long = { input: "x".repeat(MAX_MANUAL_ENTRY + 1) };
    expect(AddManualBatchSchema.safeParse({ entries: [long] }).error?.issues[0]?.message).toBe(
      `Each entry is at most ${MAX_MANUAL_ENTRY} characters.`,
    );
  });

  test(`more than ${MAX_MANUAL_BATCH} entries are refused with the cap`, () => {
    const entries = Array.from({ length: MAX_MANUAL_BATCH + 1 }, (_, i) => `co${i}.io`);
    const parsed = AddManualBatchSchema.safeParse({ entries });
    expect(parsed.error?.issues.map((i) => ({ path: i.path, message: i.message }))).toEqual([
      {
        path: ["entries"],
        message: `At most ${MAX_MANUAL_BATCH} domains at once; this list has 501.`,
      },
    ]);
    expect(AddManualBatchSchema.safeParse({ entries: entries.slice(1) }).success).toBe(true);
  });

  test(`an entry longer than ${MAX_MANUAL_ENTRY} characters is refused under entries`, () => {
    const long = `https://acme.io/${"a".repeat(MAX_MANUAL_ENTRY)}`;
    const parsed = AddManualBatchSchema.safeParse({ entries: ["acme.io", long] });
    expect(parsed.error?.issues.map((i) => ({ path: i.path, message: i.message }))).toEqual([
      { path: ["entries", 1], message: `Each entry is at most ${MAX_MANUAL_ENTRY} characters.` },
    ]);
    const fits = "a".repeat(MAX_MANUAL_ENTRY);
    expect(AddManualBatchSchema.safeParse({ entries: [fits] }).success).toBe(true);
  });

  test("an empty batch is refused", () => {
    const parsed = AddManualBatchSchema.safeParse({ entries: [] });
    expect(parsed.error?.issues.map((i) => i.message)).toEqual(["Enter at least one domain."]);
  });
});

describe("ManualRunInputSchema", () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ domain: `company-${i}.example` }));

  test("accepts 1 to 500 rows of a registrable domain with an optional name", () => {
    const input = { rows: [{ domain: "example.com", name: "Example" }, ...rows(499)] };
    expect(ManualRunInputSchema.parse(input)).toEqual(input);
  });

  test("refuses no rows, more than 500, a host that is not registrable and an empty name", () => {
    const paths = (input: unknown) =>
      ManualRunInputSchema.safeParse(input).error?.issues.map((i) => i.path.join("."));
    expect(paths({ rows: [] })).toEqual(["rows"]);
    expect(paths({ rows: rows(501) })).toEqual(["rows"]);
    expect(paths({ rows: [{ domain: "www.example.com", name: "" }] })).toEqual([
      "rows.0.domain",
      "rows.0.name",
    ]);
  });
});
