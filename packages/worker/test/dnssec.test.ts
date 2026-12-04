import { afterEach, describe, expect, test } from "bun:test";
import dgram from "node:dgram";
import { dsSigned, parseResolver } from "../src/net/dnssec";

type Reply = (query: Buffer) => Buffer | Buffer[] | undefined;

const servers: dgram.Socket[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

/** A UDP server on 127.0.0.1 that answers each query with `reply(query)`; records what it received. */
async function serve(reply: Reply) {
  const received: Buffer[] = [];
  const socket = dgram.createSocket("udp4");
  servers.push(socket);
  socket.on("message", (msg, rinfo) => {
    received.push(msg);
    const out = reply(msg);
    for (const packet of out === undefined ? [] : Array.isArray(out) ? out : [out]) {
      socket.send(packet, rinfo.port, rinfo.address);
    }
  });
  await new Promise<void>((ok) => socket.bind(0, "127.0.0.1", ok));
  const resolver = { host: "127.0.0.1", port: socket.address().port, family: 4 as const };
  return { resolver, received };
}

/** A reply to `query` with the same id and question, the given rcode, and `answers` type-43 records. */
function answer(query: Buffer, opts: { rcode?: number; ds?: number; tc?: boolean; id?: number }) {
  const question = query.subarray(12);
  const header = Buffer.alloc(12);
  header.writeUInt16BE(opts.id ?? query.readUInt16BE(0), 0);
  header.writeUInt16BE(0x8180 | (opts.rcode ?? 0) | (opts.tc ? 0x0200 : 0), 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(opts.ds ?? 0, 6);
  const rr = Buffer.alloc(12 + 4);
  rr.writeUInt16BE(0xc00c, 0);
  rr.writeUInt16BE(43, 2);
  rr.writeUInt16BE(1, 4);
  rr.writeUInt32BE(300, 6);
  rr.writeUInt16BE(4, 10);
  return Buffer.concat([header, question, ...Array.from({ length: opts.ds ?? 0 }, () => rr)]);
}

const signal = () => new AbortController().signal;

describe("dsSigned", () => {
  test("the query asks DS for the domain with recursion desired", async () => {
    const { resolver, received } = await serve((q) => answer(q, {}));
    await dsSigned("acme.example", { signal: signal(), resolver });
    const q = received[0] as Buffer;
    expect(q.readUInt16BE(4)).toBe(1);
    expect(q.readUInt16BE(2) & 0x0100).toBe(0x0100);
    const labels = ["acme", "example"].flatMap((l) => [l.length, ...Buffer.from(l)]);
    expect([...q.subarray(12, 12 + labels.length + 1)]).toEqual([...labels, 0]);
    const tail = 12 + labels.length + 1;
    expect(q.readUInt16BE(tail)).toBe(43);
    expect(q.readUInt16BE(tail + 2)).toBe(1);
  });

  test("an answer holding a DS record is signed", async () => {
    const { resolver } = await serve((q) => answer(q, { ds: 1 }));
    expect(await dsSigned("acme.example", { signal: signal(), resolver })).toBe(true);
  });

  test("NOERROR without answers and NXDOMAIN are not signed", async () => {
    const none = await serve((q) => answer(q, {}));
    expect(await dsSigned("acme.example", { signal: signal(), resolver: none.resolver })).toBe(
      false,
    );
    const nx = await serve((q) => answer(q, { rcode: 3 }));
    expect(await dsSigned("acme.example", { signal: signal(), resolver: nx.resolver })).toBe(false);
  });

  test("SERVFAIL and a truncated reply give no answer", async () => {
    const servfail = await serve((q) => answer(q, { rcode: 2 }));
    expect(
      await dsSigned("acme.example", { signal: signal(), resolver: servfail.resolver }),
    ).toBeUndefined();
    const tc = await serve((q) => answer(q, { ds: 1, tc: true }));
    expect(
      await dsSigned("acme.example", { signal: signal(), resolver: tc.resolver }),
    ).toBeUndefined();
  });

  test("a reply with another id is ignored until the timeout", async () => {
    const { resolver } = await serve((q) => answer(q, { ds: 1, id: q.readUInt16BE(0) ^ 0xffff }));
    const started = Date.now();
    expect(
      await dsSigned("acme.example", { signal: signal(), resolver, timeoutMs: 200 }),
    ).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("silence times out", async () => {
    const { resolver } = await serve(() => undefined);
    expect(
      await dsSigned("acme.example", { signal: signal(), resolver, timeoutMs: 200 }),
    ).toBeUndefined();
  });

  test("an aborted signal gives no answer", async () => {
    const { resolver } = await serve(() => undefined);
    const controller = new AbortController();
    const result = dsSigned("acme.example", { signal: controller.signal, resolver });
    controller.abort();
    expect(await result).toBeUndefined();
  });
});

describe("parseResolver", () => {
  test("resolver addresses parse with family and port", () => {
    expect(parseResolver("127.0.0.53")).toEqual({ host: "127.0.0.53", port: 53, family: 4 });
    expect(parseResolver("[::1]:5353")).toEqual({ host: "::1", port: 5353, family: 6 });
    expect(parseResolver("::1")).toEqual({ host: "::1", port: 53, family: 6 });
    expect(parseResolver("192.0.2.1:5300")).toEqual({ host: "192.0.2.1", port: 5300, family: 4 });
  });
});
