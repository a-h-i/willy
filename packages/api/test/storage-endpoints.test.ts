import { afterAll, expect, test } from "bun:test";
import { s3Store } from "../src/storage/s3";

const seen: string[] = [];
const internal = Bun.serve({
  port: 0,
  fetch(request) {
    seen.push(`${request.method} ${new URL(request.url).pathname}`);
    return new Response(null, { status: 204 });
  },
});
afterAll(() => internal.stop(true));

test("presigned URLs name the public endpoint while the API's own calls go to the internal one", async () => {
  const store = s3Store({
    endpoint: "http://willy.example:3900",
    internalEndpoint: `http://127.0.0.1:${internal.port}`,
    region: "garage",
    bucket: "willy",
    accessKeyId: "GK-test",
    secretAccessKey: "secret",
    virtualHosted: false,
  });
  expect(new URL(store.presignPut("a/b", 600)).host).toBe("willy.example:3900");
  await store.delete("a/b");
  expect(seen).toEqual(["DELETE /willy/a/b"]);
});
