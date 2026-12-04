import { describe, expect, test } from "bun:test";
import { dsSigned } from "../src/net/dnssec";
import { dmarcRecords } from "../src/tools/dnsx";

const live = process.env.WILLY_LIVE_TESTS === "1";
const signal = new AbortController().signal;
const log = () => {};

describe("live DNS security lookups (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)("DS answers tell a signed domain from an unsigned one", async () => {
    expect(await dsSigned("ietf.org", { signal })).toBe(true);
    expect(await dsSigned("google.com", { signal })).toBe(false);
  });

  test.skipIf(!live)("dnsx reads DMARC TXT and NXDOMAIN", async () => {
    const found = await dmarcRecords("google.com", { signal, log });
    expect(found?.some((r) => r.startsWith("v=DMARC1"))).toBe(true);
    const random = `w${crypto.randomUUID().slice(0, 12)}.example.com`;
    expect(await dmarcRecords(random, { signal, log })).toEqual([]);
  });
});
