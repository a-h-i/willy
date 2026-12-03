import { describe, expect, test } from "bun:test";
import { AddManualCompanySchema } from "../src/manual";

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
