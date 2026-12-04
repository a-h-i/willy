import { type Proc, superviseWorker } from "./worker-supervisor";

export type PoolProc = Proc;

export const MAX_WORKERS = 16;

export type Parsed<T> = T | { error: string };

function parseCount(value: string | undefined): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return count >= 1 && count <= MAX_WORKERS ? count : undefined;
}

const countError = `the worker count must be an integer from 1 to ${MAX_WORKERS}`;

export const WORKERS_USAGE = `usage: bun run workers -- -n <count>   (count 1 to ${MAX_WORKERS}, default 2)`;
export const DEV_USAGE = `usage: bun run dev -- [--workers <count>] [--no-worker]   (count 1 to ${MAX_WORKERS})`;

export function parseWorkersArgs(argv: string[]): Parsed<{ count: number }> {
  if (argv.length === 0) return { count: 2 };
  if (argv.length !== 2 || argv[0] !== "-n") return { error: "unknown arguments" };
  const count = parseCount(argv[1]);
  return count === undefined ? { error: countError } : { count };
}

export function parseDevArgs(argv: string[]): Parsed<{ workers: number }> {
  const flag = argv.indexOf("--workers");
  if (flag >= 0) {
    const count = parseCount(argv[flag + 1]);
    return count === undefined ? { error: countError } : { workers: count };
  }
  return { workers: argv.includes("--no-worker") ? 0 : 1 };
}

export async function pipe(stream: ReadableStream<Uint8Array>, label: string): Promise<void> {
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

export const WORKER_COMMAND = ["mise", "exec", "--", "bun", "packages/worker/src/index.ts"];

/** Spawns one worker with its output prefixed by `label`. */
export function spawnWorkerProcess(label: string, root: string, env: Record<string, string>): Proc {
  const child = Bun.spawn(WORKER_COMMAND, {
    cwd: root,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  void pipe(child.stdout as ReadableStream<Uint8Array>, label);
  void pipe(child.stderr as ReadableStream<Uint8Array>, label);
  return child;
}

export interface WorkerPoolOptions {
  count: number;
  /** Starts worker `index` (from 1). */
  spawn: (index: number) => Proc;
  ready: () => Promise<void>;
  log: (index: number, message: string) => void;
}

/** Runs `count` supervised workers; the first `stop()` sends SIGTERM and resolves once all exited, a later one kills what remains. */
export function createWorkerPool(options: WorkerPoolOptions) {
  const live = new Set<Proc>();
  let stopping = false;
  let allExited: Promise<void> | undefined;

  const supervisors = Array.from({ length: options.count }, (_, i) =>
    superviseWorker({
      spawn: () => {
        const child = options.spawn(i + 1);
        live.add(child);
        void child.exited.then(() => live.delete(child));
        return child;
      },
      ready: options.ready,
      isStopping: () => stopping,
      log: (message) => options.log(i + 1, message),
    }),
  );

  return {
    start() {
      for (const supervisor of supervisors) supervisor.start();
    },
    restart() {
      if (stopping) return;
      for (const supervisor of supervisors) supervisor.restart();
    },
    stop(): Promise<void> {
      if (allExited) {
        for (const child of live) child.kill("SIGKILL");
        return allExited;
      }
      stopping = true;
      for (const child of live) child.kill("SIGTERM");
      allExited = Promise.all([...live].map((child) => child.exited)).then(() => {});
      return allExited;
    },
  };
}
