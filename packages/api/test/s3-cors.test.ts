import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { putBucketCors } from "../src/storage/s3-cors";
import type { StorageConfig } from "../src/storage/store";

interface Seen {
  method: string;
  host: string;
  path: string;
  headers: Headers;
  body: string;
}

let seen: Seen[] = [];
let answer = 200;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    seen.push({
      method: req.method,
      host: req.headers.get("host") ?? "",
      path: `${url.pathname}${url.search}`,
      headers: req.headers,
      body: await req.text(),
    });
    return new Response(
      answer === 200
        ? ""
        : "<Error><Code>AccessDenied</Code><Message>signed with AKIDEXAMPLE</Message></Error>",
      {
        status: answer,
      },
    );
  },
});
afterAll(() => server.stop(true));

const config = (over: Partial<StorageConfig> = {}): StorageConfig => ({
  endpoint: "https://files.example",
  internalEndpoint: `http://127.0.0.1:${server.port}`,
  region: "eu-central",
  bucket: "willy-files",
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "secret",
  virtualHosted: false,
  ...over,
});

const fresh = () => {
  seen = [];
  answer = 200;
};

describe("putBucketCors", () => {
  test("puts one rule letting the origin PUT, at the internal endpoint, signed and with Content-MD5", async () => {
    fresh();
    await putBucketCors(config(), "https://willy.example");
    expect(seen).toHaveLength(1);
    const req = seen[0] as Seen;
    expect(req.method).toBe("PUT");
    expect(req.path).toBe("/willy-files?cors");
    expect(req.body).toContain("<AllowedOrigin>https://willy.example</AllowedOrigin>");
    expect(req.body).toContain("<AllowedMethod>PUT</AllowedMethod>");
    expect(req.body).toContain("<AllowedHeader>*</AllowedHeader>");
    expect(req.body).toContain("<MaxAgeSeconds>3600</MaxAgeSeconds>");
    expect(req.body.match(/<CORSRule>/g)).toHaveLength(1);
    expect(req.headers.get("content-md5")).toBe(
      createHash("md5").update(req.body).digest("base64"),
    );
    expect(req.headers.get("authorization")).toContain("Credential=AKIDEXAMPLE/");
    expect(req.headers.get("authorization")).toContain("/eu-central/s3/aws4_request");
  });

  test("throws with the store's status and error code, not its message, when it refuses", async () => {
    fresh();
    answer = 403;
    const err = await putBucketCors(config(), "https://willy.example").catch((e: Error) => e);
    expect((err as Error).message).toBe("put bucket cors: 403 AccessDenied");
  });
});
