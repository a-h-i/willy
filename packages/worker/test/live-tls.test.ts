import { describe, expect, test } from "bun:test";
import { probeWeakTls } from "../src/net/tls-probe";
import { httpx } from "../src/tools/httpx";

const live = process.env.WILLY_LIVE_TESTS === "1";
const signal = new AbortController().signal;

describe("weak TLS against live hosts (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "a TLS 1.1 host is tls:legacy-1.1",
    async () => {
      expect(await probeWeakTls("tls-v1-1.badssl.com", { signal })).toContain("tls:legacy-1.1");
    },
    30_000,
  );

  test.skipIf(!live)(
    "a 3DES host is tls:3des",
    async () => {
      expect(await probeWeakTls("3des.badssl.com", { signal })).toContain("tls:3des");
    },
    30_000,
  );

  test.skipIf(!live)(
    "httpx reports the certificate expiry of a redirecting host",
    async () => {
      const [r] = await httpx(
        ["http://badssl.com"],
        { signal, log: () => {} },
        {
          techDetect: false,
          rateLimit: 2,
        },
      );
      expect(r?.tls?.not_after).toBeString();
    },
    120_000,
  );
});
