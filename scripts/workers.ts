import {
  createWorkerPool,
  parseWorkersArgs,
  spawnWorkerProcess,
  WORKERS_USAGE,
} from "./worker-pool";
import { watchSources } from "./worker-supervisor";

const parsed = parseWorkersArgs(process.argv.slice(2));
if ("error" in parsed) {
  console.error(`${parsed.error}\n${WORKERS_USAGE}`);
  process.exit(2);
}

const { count } = parsed;
const root = new URL("..", import.meta.url).pathname;
const apiUrl = process.env.WILLY_API_URL ?? `http://127.0.0.1:${process.env.WILLY_PORT ?? 8787}`;

async function waitForApi(): Promise<void> {
  for (;;) {
    try {
      if ((await fetch(`${apiUrl}/health`)).ok) return;
    } catch {}
    await Bun.sleep(500);
  }
}

const pool = createWorkerPool({
  count,
  spawn: (index) => spawnWorkerProcess(`worker ${index}`, root, { WILLY_LOG_FORMAT: "pretty" }),
  ready: waitForApi,
  log: (index, message) => console.log(`[worker ${index}] ${message}`),
});

let signals = 0;
function onSignal(): void {
  signals += 1;
  if (signals === 1) {
    console.log(`stopping ${count} workers (Ctrl-C again to kill)`);
    void pool.stop().then(() => process.exit(0));
  } else {
    void pool.stop();
    process.exit(1);
  }
}
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

pool.start();
watchSources(
  [`${root}packages/worker/src`, `${root}packages/harness/src`, `${root}packages/shared/src`],
  pool.restart,
);
