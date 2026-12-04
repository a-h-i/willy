import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import tls from "node:tls";
import { probeWeakTls } from "../src/net/tls-probe";

const dir = `${import.meta.dir}/fixtures/tls`;
const key = await Bun.file(`${dir}/key.pem`).text();
const cert = await Bun.file(`${dir}/cert.pem`).text();
const signal = new AbortController().signal;
const servers: net.Server[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** Starts a server on 127.0.0.1 port 0 and returns its port. */
async function listen(server: net.Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return (server.address() as net.AddressInfo).port;
}

/** A local TLS server with the fixture certificate and the given protocol and cipher limits. */
function tlsServer(opts: tls.TlsOptions = {}): Promise<number> {
  const server = tls.createServer({ key, cert, ...opts }, (s) => s.end());
  server.on("tlsClientError", () => {});
  return listen(server);
}

const probe = (port: number, timeoutMs = 1000) =>
  probeWeakTls("127.0.0.1", { signal, port, timeoutMs });

describe("probeWeakTls", () => {
  test("a TLS 1.2-1.3 server with AEAD suites shows no weakness", async () => {
    const port = await tlsServer({
      minVersion: "TLSv1.2",
      ciphers: "ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384",
    });
    expect(await probe(port)).toEqual([]);
  });

  test("a server capped at TLS 1.1 is tls:legacy-1.1", async () => {
    const port = await tlsServer({
      minVersion: "TLSv1",
      maxVersion: "TLSv1.1",
      ciphers: "AES128-SHA",
    });
    expect(await probe(port)).toEqual(["tls:legacy-1.1", "tls:cbc-sha1"]);
  });

  test("a server capped at TLS 1.0 is tls:legacy-1.0", async () => {
    const port = await tlsServer({
      minVersion: "TLSv1",
      maxVersion: "TLSv1",
      ciphers: "AES128-SHA",
    });
    expect(await probe(port)).toEqual(["tls:legacy-1.0", "tls:cbc-sha1"]);
  });

  test("a server accepting DES-CBC3-SHA is tls:3des", async () => {
    const port = await tlsServer({ maxVersion: "TLSv1.2", ciphers: "DES-CBC3-SHA" });
    const found = await probe(port);
    expect(found).toContain("tls:3des");
    expect(found).not.toContain("tls:cbc-sha1");
  });

  test("a server accepting ECDHE-RSA-AES128-SHA is tls:cbc-sha1", async () => {
    const port = await tlsServer({
      minVersion: "TLSv1.2",
      maxVersion: "TLSv1.2",
      ciphers: "ECDHE-RSA-AES128-SHA",
    });
    expect(await probe(port)).toEqual(["tls:cbc-sha1"]);
  });

  test("a silent TCP server times out with no weakness", async () => {
    const port = await listen(net.createServer(() => {}));
    const started = Date.now();
    expect(await probe(port, 200)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a closed port gives no weakness", async () => {
    const port = await listen(net.createServer());
    for (const s of servers.splice(0)) s.close();
    expect(await probe(port)).toEqual([]);
  });

  test("an aborted probe stops without a weakness", async () => {
    const port = await listen(net.createServer(() => {}));
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 50);
    const started = Date.now();
    expect(await probeWeakTls("127.0.0.1", { signal: ctl.signal, port, timeoutMs: 5000 })).toEqual(
      [],
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
