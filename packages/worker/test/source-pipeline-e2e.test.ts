import { afterEach, describe, expect, test } from "bun:test";
import { runHarness } from "@willy/harness";
import type { EntityViewResponse } from "@willy/shared/engine";
import { silentLogger } from "@willy/shared/log";
import { seedPipelines } from "../../api/src/engine/seed";
import { PIPELINE_SEEDS } from "../../api/src/pipelines/seeds";
import { serveOptions } from "../../api/src/serve";
import { createWorkerToken } from "../../api/src/workers/tokens";
import { testApp } from "../../api/test/helpers";
import { loadConfig } from "../src/config";
import { willyTools } from "../src/plugins";

const hasDatabase = Boolean(process.env.TEST_DATABASE_URL);
const NOW = new Date("2025-06-01T00:00:00.000Z");

let server: ReturnType<typeof Bun.serve> | undefined;
let stop: (() => Promise<unknown>) | undefined;

afterEach(async () => {
  await stop?.();
  await server?.stop(true);
  server = undefined;
  stop = undefined;
});

/** A fetch that serves the YC fixture for the directory's URL. */
const ycFetch = (body: string): typeof fetch =>
  (async (input: string | URL | Request) =>
    String(input).includes("yc-oss.github.io")
      ? new Response(body)
      : new Response("not found", { status: 404 })) as unknown as typeof fetch;

async function until<T>(read: () => Promise<T | undefined>, seconds = 15): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for the seeded pipeline's run");
    await Bun.sleep(50);
  }
}

describe("a seeded source pipeline against the API", () => {
  test.skipIf(!hasDatabase)(
    "a click on YC directory has a worker add its companies with their source findings",
    async () => {
      const { app, db } = await testApp();
      await seedPipelines(db, PIPELINE_SEEDS);
      const { token } = await createWorkerToken(db, "w");
      server = Bun.serve(serveOptions(app, { port: 0 }));

      const ctl = new AbortController();
      const tools = await willyTools({
        config: loadConfig({ WILLY_API_URL: "http://api.test", WILLY_WORKER_TOKEN: token }),
        fetch: ycFetch(await Bun.file(`${import.meta.dir}/fixtures/sources/yc-all.json`).text()),
        spacingMs: 0,
        now: () => NOW,
      });
      const harness = runHarness({
        apiUrl: `http://localhost:${server.port}`,
        token,
        instance: "test-host:1",
        buildVersion: "0.0.0",
        lanes: { deterministic: 2, local_llm: 0, remote_llm: 0, metered_api: 0 },
        tools,
        connectors: [],
        logger: silentLogger,
        signal: ctl.signal,
      });
      stop = async () => {
        ctl.abort();
        await harness;
      };

      const pipelines = (await (await app.request("/pipelines")).json()) as {
        id: string;
        name: string;
      }[];
      const yc = pipelines.find((p) => p.name === "YC directory");
      if (!yc) throw new Error("YC directory is not seeded");
      const started = await app.request(`/pipelines/${yc.id}/runs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(started.status).toBe(201);

      const company = await until(async () => {
        const list = (await (await app.request("/companies")).json()) as {
          items: { id: string; domain: string }[];
        };
        return list.items.find((c) => c.domain === "alpha-labs.example");
      });

      const lead = await app.request(`/leads/${company.id}`);
      expect(lead.status).toBe(200);
      const view = (await (
        await app.request(`/entities/company/${company.id}/view`)
      ).json()) as EntityViewResponse;
      expect(Object.keys(view.findings).sort()).toEqual([
        "source.yc.batch",
        "source.yc.is_hiring",
        "source.yc.posted_at",
        "source.yc.regions",
        "source.yc.status",
        "source.yc.tags",
        "source.yc.team_size",
      ]);
      expect(view.findings["source.yc.team_size"]?.value).toBe(12);
    },
  );
});
