import { randomInt } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";

export interface Resolver {
  host: string;
  port: number;
  family: 4 | 6;
}

const DS = 43;
const DEFAULT_TIMEOUT_MS = 3000;

/** A resolver address ("1.2.3.4", "1.2.3.4:53", "::1", "[::1]:53") as host, port and IP family. */
export function parseResolver(server: string): Resolver {
  const bracketed = /^\[(.+)\](?::(\d+))?$/.exec(server);
  if (bracketed) return { host: bracketed[1] ?? "", port: Number(bracketed[2] ?? 53), family: 6 };
  if (server.includes(":") && server.split(":").length === 2) {
    const [host = "", port = "53"] = server.split(":");
    return { host, port: Number(port), family: 4 };
  }
  return { host: server, port: 53, family: server.includes(":") ? 6 : 4 };
}

function dsQuery(domain: string, id: number): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(0x0100, 2);
  header.writeUInt16BE(1, 4);
  const name = Buffer.concat([
    ...domain
      .split(".")
      .filter(Boolean)
      .map((label) => Buffer.concat([Buffer.from([label.length]), Buffer.from(label)])),
    Buffer.from([0]),
  ]);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(DS, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([header, name, tail]);
}

/** Offset after a (possibly compressed) name starting at `at`. */
function skipName(msg: Buffer, at: number): number {
  let pos = at;
  while (pos < msg.length) {
    const len = msg[pos] ?? 0;
    if (len === 0) return pos + 1;
    if ((len & 0xc0) === 0xc0) return pos + 2;
    pos += len + 1;
  }
  return msg.length;
}

/** True when the reply to a DS query holds a DS record, false for none, undefined for a failure. */
function judge(msg: Buffer): boolean | undefined {
  if (msg.length < 12) return undefined;
  const flags = msg.readUInt16BE(2);
  const rcode = flags & 0xf;
  if (flags & 0x0200 || (rcode !== 0 && rcode !== 3)) return undefined;
  if (rcode === 3) return false;
  let pos = 12;
  for (let i = 0; i < msg.readUInt16BE(4); i++) pos = skipName(msg, pos) + 4;
  for (let i = 0; i < msg.readUInt16BE(6); i++) {
    pos = skipName(msg, pos);
    if (pos + 10 > msg.length) return undefined;
    if (msg.readUInt16BE(pos) === DS) return true;
    pos += 10 + msg.readUInt16BE(pos + 8);
  }
  return false;
}

/** Whether the domain has a DS record at its parent, from one UDP query to the resolver; undefined when it fails or times out. */
export function dsSigned(
  domain: string,
  opts: { signal: AbortSignal; resolver?: Resolver; timeoutMs?: number },
): Promise<boolean | undefined> {
  const resolver = opts.resolver ?? parseResolver(dns.getServers()[0] ?? "127.0.0.53");
  const id = randomInt(0x10000);
  return new Promise((resolve) => {
    const socket = dgram.createSocket(resolver.family === 6 ? "udp6" : "udp4");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (value: boolean | undefined) => {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      socket.close();
      resolve(value);
    };
    const onAbort = () => done(undefined);
    if (opts.signal.aborted) return done(undefined);
    opts.signal.addEventListener("abort", onAbort);
    timer = setTimeout(() => done(undefined), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    socket.on("error", () => done(undefined));
    socket.on("message", (msg, rinfo) => {
      if (rinfo.port !== resolver.port || msg.length < 12 || msg.readUInt16BE(0) !== id) return;
      done(judge(msg));
    });
    socket.send(dsQuery(domain, id), resolver.port, resolver.host, (err) => {
      if (err) done(undefined);
    });
  });
}
