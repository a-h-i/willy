import { isIP } from "node:net";
import tls from "node:tls";

export type TlsWeakness = "tls:legacy-1.0" | "tls:legacy-1.1" | "tls:3des" | "tls:cbc-sha1";

const TIMEOUT_MS = 8000;
const PORT = 443;
const TRIPLE_DES = ["DES-CBC3-SHA", "ECDHE-RSA-DES-CBC3-SHA"];
const CBC_SHA1 = [
  "ECDHE-ECDSA-AES128-SHA",
  "ECDHE-ECDSA-AES256-SHA",
  "ECDHE-RSA-AES128-SHA",
  "ECDHE-RSA-AES256-SHA",
  "AES128-SHA",
  "AES256-SHA",
];

/** The given suites this TLS library can offer, joined as a cipher list. */
const available = (names: string[]): string => {
  const known = new Set(tls.getCiphers().map((c) => c.toLowerCase()));
  return names.filter((n) => known.has(n.toLowerCase())).join(":");
};

/** One handshake with the given limits; the negotiated protocol, or undefined when it does not complete. */
function handshake(
  host: string,
  opts: { port: number; timeoutMs: number; signal: AbortSignal },
  limits: Pick<tls.ConnectionOptions, "minVersion" | "maxVersion" | "ciphers">,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    if (opts.signal.aborted || limits.ciphers === "") return resolve(undefined);
    let socket: tls.TLSSocket;
    try {
      socket = tls.connect({
        host,
        port: opts.port,
        rejectUnauthorized: false,
        ...(isIP(host) ? {} : { servername: host }),
        ...limits,
      });
    } catch {
      return resolve(undefined);
    }
    const done = (protocol: string | undefined) => {
      clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      socket.destroy();
      resolve(protocol);
    };
    const onAbort = () => done(undefined);
    const timer = setTimeout(() => done(undefined), opts.timeoutMs);
    opts.signal.addEventListener("abort", onAbort, { once: true });
    socket.once("secureConnect", () => done(socket.getProtocol() ?? undefined));
    socket.on("error", () => done(undefined));
  });
}

/** Weak TLS classes a host accepts, from three sequential handshakes that send no data and check no certificate. */
export async function probeWeakTls(
  host: string,
  opts: { signal: AbortSignal; port?: number; timeoutMs?: number },
): Promise<TlsWeakness[]> {
  const conn = {
    port: opts.port ?? PORT,
    timeoutMs: opts.timeoutMs ?? TIMEOUT_MS,
    signal: opts.signal,
  };
  const found: TlsWeakness[] = [];
  const legacy = await handshake(host, conn, { minVersion: "TLSv1", maxVersion: "TLSv1.1" });
  if (legacy === "TLSv1") found.push("tls:legacy-1.0");
  if (legacy === "TLSv1.1") found.push("tls:legacy-1.1");
  const weakSuite = { minVersion: "TLSv1", maxVersion: "TLSv1.2" } as const;
  if (await handshake(host, conn, { ...weakSuite, ciphers: available(TRIPLE_DES) })) {
    found.push("tls:3des");
  }
  if (await handshake(host, conn, { ...weakSuite, ciphers: available(CBC_SHA1) })) {
    found.push("tls:cbc-sha1");
  }
  return found;
}
