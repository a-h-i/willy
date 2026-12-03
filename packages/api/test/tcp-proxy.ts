import { createServer, type Server, type Socket, connect as tcpConnect } from "node:net";

/** A TCP proxy to `target` whose connections `cut` drops and refuses until `restore`; `dials` counts connections. */
export async function tcpProxy(target: URL, opts: { up?: boolean } = {}) {
  let up = opts.up ?? true;
  let dials = 0;
  const sockets = new Set<Socket>();
  const server: Server = createServer((client) => {
    dials++;
    if (!up) {
      client.destroy();
      return;
    }
    const upstream = tcpConnect(Number(target.port), target.hostname);
    client.pipe(upstream);
    upstream.pipe(client);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => {});
      socket.on("close", () => {
        sockets.delete(socket);
        client.destroy();
        upstream.destroy();
      });
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const cut = () => {
    up = false;
    for (const socket of sockets) socket.destroy();
  };
  return {
    url: `nats://127.0.0.1:${port}`,
    dials: () => dials,
    cut,
    restore() {
      up = true;
    },
    close(): Promise<void> {
      cut();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
