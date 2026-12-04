import { watch } from "node:fs";

export interface Proc {
  exited: Promise<number>;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
}

/** Calls `onChange` once, `delayMs` after the last change under any of `dirs`; returns a function that stops watching. */
export function watchSources(dirs: string[], onChange: () => void, delayMs = 300): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const watchers = dirs.map((dir) =>
    watch(dir, { recursive: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(onChange, delayMs);
    }),
  );
  return () => {
    clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}

export interface SupervisorOptions {
  spawn: () => Proc;
  /** Resolves once the API answers, before an unrequested restart. */
  ready: () => Promise<void>;
  isStopping: () => boolean;
  log: (message: string) => void;
  now?: () => number;
  window?: { ms: number; max: number };
}

/** Keeps one worker running: an unrequested exit restarts it once the API is ready (the window's `max` exits park it until the next source change); `restart()` stops it with SIGTERM, waits for it to exit and starts it again without counting. */
export function superviseWorker(options: SupervisorOptions) {
  const { spawn, ready, isStopping, log, now = Date.now } = options;
  const { ms, max } = options.window ?? { ms: 60_000, max: 3 };
  const requested = new WeakSet<Proc>();
  const exits: number[] = [];
  let current: Proc | undefined;
  let parked = false;

  const run = () => {
    const child = spawn();
    current = child;
    void child.exited.then(() => {
      if (current === child) current = undefined;
      if (isStopping()) return;
      if (requested.has(child)) {
        log("restarting after a source change");
        return run();
      }
      const at = now();
      exits.push(at);
      while (exits.length > 0 && at - (exits[0] ?? at) > ms) exits.shift();
      if (exits.length >= max) {
        log(`stopped after ${max} exits; waiting for a source change`);
        parked = true;
        return;
      }
      void ready().then(() => {
        if (isStopping()) return;
        log("restarting");
        run();
      });
    });
  };

  return {
    start: run,
    restart() {
      if (parked) {
        parked = false;
        exits.length = 0;
        return run();
      }
      if (!current || requested.has(current)) return;
      requested.add(current);
      current.kill("SIGTERM");
    },
  };
}
