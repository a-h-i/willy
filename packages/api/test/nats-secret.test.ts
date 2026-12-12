import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureNatsSecret } from "../src/deploy/nats-secret";
import { publicKey } from "../src/live/keys";

interface Seen {
  method: string;
  path: string;
  auth: string | null;
  body: unknown;
}

/** A CA and a server certificate for 127.0.0.1 signed by it, as a cluster's API server has. */
function serverTls(): { ca: string; cert: string; key: string } {
  const dir = mkdtempSync(join(tmpdir(), "willy-kube-tls-"));
  const run = (...args: string[]) => {
    const proc = Bun.spawnSync(["openssl", ...args], { cwd: dir, stderr: "pipe" });
    if (!proc.success) throw new Error(proc.stderr.toString());
  };
  try {
    run(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=test-ca",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
    );
    run(
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=kubernetes",
      "-keyout",
      "server.key",
      "-out",
      "server.csr",
    );
    writeFileSync(join(dir, "ext"), "subjectAltName=IP:127.0.0.1\n");
    run(
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "1",
      "-extfile",
      "ext",
      "-out",
      "server.crt",
    );
    const read = (f: string) => readFileSync(join(dir, f), "utf8");
    return { ca: read("ca.crt"), cert: read("server.crt"), key: read("server.key") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const tls = serverTls();
let seen: Seen[] = [];
let existing = false;
let refuse = false;
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  tls: { cert: tls.cert, key: tls.key },
  async fetch(req) {
    const url = new URL(req.url);
    const text = await req.text();
    seen.push({
      method: req.method,
      path: url.pathname,
      auth: req.headers.get("authorization"),
      body: text ? JSON.parse(text) : null,
    });
    if (refuse) return Response.json({ reason: "Forbidden" }, { status: 403 });
    if (req.method === "GET") {
      return existing
        ? Response.json({ kind: "Secret", metadata: { name: "willy-nats-seeds" } })
        : Response.json({ reason: "NotFound" }, { status: 404 });
    }
    return Response.json({ kind: "Secret" }, { status: 201 });
  },
});
afterAll(() => server.stop(true));

const kube = {
  base: `https://127.0.0.1:${server.port}`,
  token: "sa-token",
  namespace: "willy",
  ca: tls.ca,
};
const fresh = (state: { existing?: boolean; refuse?: boolean } = {}) => {
  seen = [];
  existing = state.existing ?? false;
  refuse = state.refuse ?? false;
};
const decode = (b64: string) => Buffer.from(b64, "base64").toString();

describe("ensureNatsSecret", () => {
  test("creates the Secret with fresh seeds and the account's public key when it does not exist", async () => {
    fresh();
    expect(await ensureNatsSecret(kube, "willy-nats-seeds", { instance: "prod" })).toBe("created");
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
      "GET /api/v1/namespaces/willy/secrets/willy-nats-seeds",
      "POST /api/v1/namespaces/willy/secrets",
    ]);
    expect(seen.every((s) => s.auth === "Bearer sa-token")).toBe(true);
    const secret = seen[1]?.body as {
      metadata: { name: string; labels?: Record<string, string>; annotations?: unknown };
      data: Record<string, string>;
    };
    expect(secret.metadata.name).toBe("willy-nats-seeds");
    expect(secret.metadata.labels).toEqual({
      "app.kubernetes.io/name": "willy",
      "app.kubernetes.io/instance": "prod",
    });
    expect(secret.metadata.annotations).toBeUndefined();
    const data = Object.fromEntries(Object.entries(secret.data).map(([k, v]) => [k, decode(v)]));
    expect(Object.keys(data).sort()).toEqual([
      "WILLY_NATS_ACCOUNT",
      "WILLY_NATS_ACCOUNT_SEED",
      "WILLY_NATS_OPERATOR_SEED",
      "WILLY_NATS_SIGNING_SEED",
      "WILLY_NATS_SYSTEM_SEED",
    ]);
    expect(data.WILLY_NATS_ACCOUNT).toBe(publicKey(data.WILLY_NATS_ACCOUNT_SEED as string));
  });

  test("leaves an existing Secret untouched", async () => {
    fresh({ existing: true });
    expect(await ensureNatsSecret(kube, "willy-nats-seeds", { instance: "prod" })).toBe("kept");
    expect(seen.map((s) => s.method)).toEqual(["GET"]);
  });

  test("throws with the status when the API server refuses", async () => {
    fresh({ refuse: true });
    await expect(ensureNatsSecret(kube, "willy-nats-seeds", { instance: "prod" })).rejects.toThrow(
      "403",
    );
  });

  test("refuses an API server whose certificate the given CA did not sign", async () => {
    fresh();
    await expect(
      ensureNatsSecret({ ...kube, ca: serverTls().ca }, "willy-nats-seeds", { instance: "prod" }),
    ).rejects.toThrow();
    expect(seen).toEqual([]);
  });
});
