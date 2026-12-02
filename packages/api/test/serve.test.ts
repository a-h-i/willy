import { expect, test } from "bun:test";
import { serveOptions } from "../src/serve";
import { createWorkerToken } from "../src/workers/tokens";
import { testApp, workerApi } from "./helpers";

async function withServer<T>(
  app: { fetch: (request: Request) => Response | Promise<Response> },
  use: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const server = Bun.serve(serveOptions(app, { port: 0 }));
  try {
    return await use(`http://127.0.0.1:${server.port}`);
  } finally {
    await server.stop(true);
  }
}

test("requests that stay silent past Bun's default 10 s idle timeout still complete", async () => {
  const { app, db } = await testApp();
  const { token } = await createWorkerToken(db, "slow");
  const session = await workerApi(app, token, { capabilities: ["job:ping"] }).sessionId();
  const claim = withServer(app, async (url) => {
    const res = await fetch(`${url}/workers/session/${session}/claim`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ want: ["job:ping"], max: 1, waitSeconds: 12 }),
    });
    return { status: res.status, body: await res.json() };
  });
  const slow = {
    fetch: async () => {
      await Bun.sleep(13_000);
      return new Response("late");
    },
  };
  const quiet = withServer(slow, async (url) => (await fetch(url)).text());

  expect(await claim).toEqual({ status: 200, body: [] });
  expect(await quiet).toBe("late");
}, 25_000);
