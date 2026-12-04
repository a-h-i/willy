import { describe, expect, test } from "bun:test";
import {
  createWorkerPool,
  type PoolProc,
  parseDevArgs,
  parseWorkersArgs,
} from "../../../scripts/worker-pool";

function fakeProc() {
  let exit: (code: number) => void = () => {};
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  const signals: string[] = [];
  const proc: PoolProc & { signals: string[]; exit: (code: number) => void } = {
    exited,
    signals,
    exit,
    kill: (signal) => {
      signals.push(signal);
    },
  };
  return proc;
}

type Fake = ReturnType<typeof fakeProc>;

function setup(count: number, ready: () => Promise<void> = () => Promise.resolve()) {
  const procs: Fake[] = [];
  const indexes: number[] = [];
  const logs: string[] = [];
  const pool = createWorkerPool({
    count,
    spawn: (index) => {
      const proc = fakeProc();
      procs.push(proc);
      indexes.push(index);
      return proc;
    },
    ready,
    log: (index, message) => logs.push(`${index}: ${message}`),
  });
  return { pool, procs, indexes, logs };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("createWorkerPool", () => {
  test("start spawns one worker per count, numbered from 1", () => {
    const { pool, procs, indexes } = setup(3);
    pool.start();
    expect(procs).toHaveLength(3);
    expect(indexes).toEqual([1, 2, 3]);
  });

  test("the first stop sends SIGTERM to every worker and resolves once all exited", async () => {
    const { pool, procs } = setup(2);
    pool.start();
    let done = false;
    void pool.stop().then(() => {
      done = true;
    });
    expect(procs.map((p) => p.signals)).toEqual([["SIGTERM"], ["SIGTERM"]]);
    procs[0]?.exit(0);
    await tick();
    expect(done).toBe(false);
    procs[1]?.exit(0);
    await tick();
    expect(done).toBe(true);
  });

  test("the second stop kills the workers that remain", async () => {
    const { pool, procs } = setup(3);
    pool.start();
    void pool.stop();
    procs[0]?.exit(0);
    await tick();
    void pool.stop();
    expect(procs[0]?.signals).toEqual(["SIGTERM"]);
    expect(procs[1]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(procs[2]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("a worker that exits while stopping is not restarted", async () => {
    const { pool, procs } = setup(2);
    pool.start();
    void pool.stop();
    procs[0]?.exit(1);
    procs[1]?.exit(0);
    await tick();
    expect(procs).toHaveLength(2);
  });

  test("a worker that crashed before the stop is not restarted once the API is ready", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { pool, procs } = setup(1, () => gate);
    pool.start();
    procs[0]?.exit(1);
    await tick();
    void pool.stop();
    release();
    await tick();
    expect(procs).toHaveLength(1);
  });

  test("a source change does not restart workers while stopping", async () => {
    const { pool, procs } = setup(2);
    pool.start();
    void pool.stop();
    pool.restart();
    expect(procs.map((p) => p.signals)).toEqual([["SIGTERM"], ["SIGTERM"]]);
  });

  test("a crashed worker restarts on its own, the others keep running", async () => {
    const { pool, procs, indexes } = setup(2);
    pool.start();
    procs[0]?.exit(1);
    await tick();
    expect(indexes).toEqual([1, 2, 1]);
    expect(procs[1]?.signals).toEqual([]);
  });

  test("a source change restarts every worker after it exits", async () => {
    const { pool, procs } = setup(2);
    pool.start();
    pool.restart();
    expect(procs.map((p) => p.signals)).toEqual([["SIGTERM"], ["SIGTERM"]]);
    procs[0]?.exit(0);
    procs[1]?.exit(0);
    await tick();
    expect(procs).toHaveLength(4);
  });

  test("stop resolves at once when no worker is running", async () => {
    const { pool } = setup(2);
    await pool.stop();
  });
});

describe("parseWorkersArgs", () => {
  test("defaults to 2 workers", () => {
    expect(parseWorkersArgs([])).toEqual({ count: 2 });
  });

  test("reads -n", () => {
    expect(parseWorkersArgs(["-n", "5"])).toEqual({ count: 5 });
    expect(parseWorkersArgs(["-n", "1"])).toEqual({ count: 1 });
    expect(parseWorkersArgs(["-n", "16"])).toEqual({ count: 16 });
  });

  test.each([
    [["-n"]],
    [["-n", "0"]],
    [["-n", "17"]],
    [["-n", "-2"]],
    [["-n", "2.5"]],
    [["-n", "abc"]],
    [["-n", ""]],
    [["-n", "1e1"]],
    [["-n", "3", "extra"]],
    [["--count", "3"]],
  ])("rejects %j", (argv) => {
    expect(parseWorkersArgs(argv)).toEqual({ error: expect.any(String) });
  });
});

describe("parseDevArgs", () => {
  test("defaults to one worker", () => {
    expect(parseDevArgs([])).toEqual({ workers: 1 });
  });

  test("--workers sets the count", () => {
    expect(parseDevArgs(["--workers", "3"])).toEqual({ workers: 3 });
  });

  test("--no-worker turns the workers off", () => {
    expect(parseDevArgs(["--no-worker"])).toEqual({ workers: 0 });
  });

  test.each([[["--workers"]], [["--workers", "0"]], [["--workers", "17"]], [["--workers", "x"]]])(
    "rejects %j",
    (argv) => {
      expect(parseDevArgs(argv)).toEqual({ error: expect.any(String) });
    },
  );
});
