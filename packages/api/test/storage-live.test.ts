import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readStorageEnv } from "../../../scripts/storage";
import { s3Store } from "../src/storage/s3";
import { putBucketCors } from "../src/storage/s3-cors";
import { type StorageConfig, StoreTimeoutError } from "../src/storage/store";

const env = readStorageEnv(join(import.meta.dir, "../../../.env.local"));
const requested = process.env.WILLY_LIVE_TESTS === "1";
const live = requested && env !== null;
if (requested && !env) {
  console.warn(
    "object store live tests skipped: .env.local has no storage values; run bun run storage:up first",
  );
}

/** The compose Garage's test bucket, with the keys `bun run storage:up` wrote to `.env.local`. */
function liveConfig(): StorageConfig {
  if (!env) throw new Error("no storage values in .env.local");
  return {
    endpoint: env.WILLY_S3_ENDPOINT as string,
    internalEndpoint: env.WILLY_S3_ENDPOINT as string,
    region: env.WILLY_S3_REGION as string,
    bucket: "willy-test",
    accessKeyId: env.WILLY_S3_ACCESS_KEY_ID as string,
    secretAccessKey: env.WILLY_S3_SECRET_ACCESS_KEY as string,
    virtualHosted: false,
  };
}

const key = () => `live/${crypto.randomUUID()}`;

describe("object store (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "a store whose endpoint drops packets fails with StoreTimeoutError within the timeout",
    async () => {
      const store = s3Store(
        { ...liveConfig(), internalEndpoint: "http://10.255.255.1:9" },
        { timeoutMs: 200 },
      );
      for (const call of [() => store.stat("gone"), () => store.delete("gone")]) {
        const started = performance.now();
        await expect(call()).rejects.toBeInstanceOf(StoreTimeoutError);
        expect(performance.now() - started).toBeLessThan(1_000);
      }
    },
  );

  test.skipIf(!live)("a presigned PUT stores the bytes and stat reports their size", async () => {
    const store = s3Store(liveConfig());
    const k = key();
    const res = await fetch(store.presignPut(k, 600), {
      method: "PUT",
      body: new Uint8Array(70_000),
    });
    expect(res.status).toBe(200);
    expect(await store.stat(k)).toEqual({ size: 70_000 });
    await store.delete(k);
  });

  test.skipIf(!live)("a presigned GET sends the given type and disposition", async () => {
    const store = s3Store(liveConfig());
    const k = key();
    await fetch(store.presignPut(k, 600), { method: "PUT", body: "attention must be paid" });
    const disposition = `attachment; filename="pitch.txt"; filename*=UTF-8''pitch%20n%C3%B8tes.txt`;
    const res = await fetch(
      store.presignGet(k, { expiresInSeconds: 60, contentType: "text/plain", disposition }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(res.headers.get("content-disposition")).toBe(disposition);
    expect(await res.text()).toBe("attention must be paid");
    await store.delete(k);
  });

  test.skipIf(!live)("stat of a missing key is null", async () => {
    expect(await s3Store(liveConfig()).stat(key())).toBeNull();
  });

  test.skipIf(!live)("delete removes the object and deleting again succeeds", async () => {
    const store = s3Store(liveConfig());
    const k = key();
    await fetch(store.presignPut(k, 600), { method: "PUT", body: "brooklyn" });
    expect(await store.stat(k)).toEqual({ size: 8 });
    await store.delete(k);
    expect(await store.stat(k)).toBeNull();
    await store.delete(k);
  });

  test.skipIf(!live)("putBucketCors lets the origin's browsers PUT to the bucket", async () => {
    const config = liveConfig();
    const origin = `https://${crypto.randomUUID()}.example`;
    await putBucketCors(config, origin);
    const res = await fetch(`${config.endpoint}/${config.bucket}/${key()}`, {
      method: "OPTIONS",
      headers: { origin, "access-control-request-method": "PUT" },
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(origin);
  });
});
