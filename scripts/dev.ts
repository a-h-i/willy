import { readFileSync } from "node:fs";
import { superviseWorker, watchSources } from "./worker-supervisor";

const root = new URL("..", import.meta.url).pathname;
const apiUrl = process.env.WILLY_API_URL ?? `http://127.0.0.1:${process.env.WILLY_PORT ?? 8787}`;
const envFile = `${root}.env.local`;
const withWorker = !process.argv.includes("--no-worker");

const children: Bun.Subprocess[] = [];
let stopping = false;

function stop(code: number): void {
  if (!stopping) {
    stopping = true;
    for (const child of children) child.kill("SIGTERM");
  }
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
    process.exit(code);
  }, 3000).unref();
  Promise.all(children.map((c) => c.exited)).then(() => process.exit(code));
}

async function pipe(stream: ReadableStream<Uint8Array>, label: string): Promise<void> {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines) console.log(`[${label}] ${line}`);
  }
  if (pending) console.log(`[${label}] ${pending}`);
}

function start(
  label: string,
  cmd: string[],
  env: Record<string, string> = {},
  cwd = root,
  onExit?: (code: number) => void,
): Bun.Subprocess {
  if (stopping) throw new Error("stopped");
  const child = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  children.push(child);
  void pipe(child.stdout as ReadableStream<Uint8Array>, label);
  void pipe(child.stderr as ReadableStream<Uint8Array>, label);
  void child.exited.then((code) => {
    if (stopping) return;
    console.log(`[${label}] exited with code ${code}`);
    if (onExit) onExit(code);
    else stop(code === 0 ? 1 : code);
  });
  return child;
}

async function runOnce(label: string, cmd: string[]): Promise<void> {
  if (stopping) throw new Error("stopped");
  const child = Bun.spawn(cmd, { cwd: root, stdout: "pipe", stderr: "pipe" });
  void pipe(child.stdout as ReadableStream<Uint8Array>, label);
  void pipe(child.stderr as ReadableStream<Uint8Array>, label);
  if ((await child.exited) !== 0) throw new Error(`${label} failed`);
}

async function waitForApi(): Promise<void> {
  for (let i = 0; i < 120 && !stopping; i++) {
    try {
      if ((await fetch(`${apiUrl}/health`)).ok) return;
    } catch {}
    await Bun.sleep(500);
  }
  if (!stopping) throw new Error("api did not become healthy");
}

const WORKER_SOURCES = [`${root}packages/worker/src`, `${root}packages/shared/src`];

/** Runs the worker under supervision and restarts it, after it has closed its session, when its sources change. */
function startWorker(token: string): void {
  const worker = superviseWorker({
    spawn: () => {
      const child = start(
        "worker",
        ["mise", "exec", "--", "bun", "packages/worker/src/index.ts"],
        {
          WILLY_API_URL: apiUrl,
          WILLY_WORKER_TOKEN: token,
          WILLY_OLLAMA_URL: process.env.WILLY_OLLAMA_URL ?? "http://127.0.0.1:11434",
          WILLY_LOG_FORMAT: "pretty",
        },
        root,
        () => {},
      );
      void child.exited.then(() => {
        const index = children.indexOf(child);
        if (index >= 0) children.splice(index, 1);
      });
      return child;
    },
    ready: waitForApi,
    isStopping: () => stopping,
    log: (message) => console.log(`[worker] ${message}`),
  });
  worker.start();
  watchSources(WORKER_SOURCES, worker.restart);
}

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

try {
  await runOnce("db", ["docker", "compose", "up", "-d", "--wait", "db"]);
  await runOnce("storage", ["bun", "scripts/storage.ts"]);
  await runOnce("nats", ["bun", "scripts/nats.ts"]);
  start("api", ["bun", "--watch", "packages/api/src/index.ts"], { WILLY_LOG_FORMAT: "pretty" });
  await waitForApi();
  if (stopping) throw new Error("stopped");
  start("background", ["bun", "--watch", "packages/api/src/background.ts"], {
    WILLY_LOG_FORMAT: "pretty",
  });
  await runOnce("token", ["bun", "packages/api/src/dev-worker-token.ts", envFile]);
  const token = readFileSync(envFile, "utf8").match(/^WILLY_WORKER_TOKEN=(.+)$/m)?.[1];
  if (!token) throw new Error("no worker token in .env.local");
  if (withWorker) startWorker(token);
  const webDir = `${root}packages/web`;
  const vite = `${webDir}/node_modules/vite/bin/vite.js`;
  start("web", [process.execPath, vite], { VITE_WILLY_API_URL: apiUrl }, webDir);
  console.log(`willy is starting: web http://127.0.0.1:5173, api ${apiUrl}`);
} catch (err) {
  if (!stopping) {
    console.error(err instanceof Error ? err.message : err);
    stop(1);
  }
}
