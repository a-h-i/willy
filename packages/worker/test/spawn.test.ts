import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { jsonLines, runTool, ToolError } from "../src/tools/spawn";

const bin = (name: string) => join(import.meta.dir, "fixtures/bin", name);
const never = () => new AbortController().signal;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function goneWithin(pids: number[], ms: number) {
  const until = Date.now() + ms;
  while (Date.now() < until && pids.some(alive)) await Bun.sleep(20);
  return pids.every((p) => !alive(p));
}

const pidfile = () => join(mkdtempSync(join(tmpdir(), "willy-spawn-")), "pids");
const pidsOf = (file: string) => readFileSync(file, "utf8").trim().split("\n").map(Number);

describe("runTool", () => {
  test("returns stdout and passes stdin", async () => {
    const res = await runTool("cat", [], { signal: never(), stdin: "hello", timeoutMs: 5000 });
    expect(res).toEqual({ stdout: "hello", stderr: "", code: 0 });
  });

  test("abort kills the child process group and rejects promptly", async () => {
    const file = pidfile();
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 100);
    const started = Date.now();
    await expect(
      runTool(bin("sleeper"), [file], { signal: ctl.signal, timeoutMs: 60_000 }),
    ).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(1000);
    expect(await goneWithin(pidsOf(file), 1000)).toBe(true);
  });

  test("timeout kills the child process group", async () => {
    const file = pidfile();
    await expect(
      runTool(bin("sleeper"), [file], { signal: never(), timeoutMs: 200 }),
    ).rejects.toThrow(/timed out/);
    expect(await goneWithin(pidsOf(file), 1000)).toBe(true);
  });

  test("non-zero exit throws ToolError with the stderr tail", async () => {
    const err = await runTool(bin("failer"), [], { signal: never(), timeoutMs: 5000 }).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(ToolError);
    expect(err.code).toBe(3);
    expect(err.message).toContain("boom: bad input");
  });

  test("output over the limit kills the process and throws ToolError", async () => {
    await expect(
      runTool(bin("flood"), [], { signal: never(), timeoutMs: 10_000, maxOutputBytes: 1000 }),
    ).rejects.toBeInstanceOf(ToolError);
  });

  test("enough lines stops the tool and returns exactly those lines", async () => {
    const res = await runTool(bin("flood"), [], {
      signal: never(),
      timeoutMs: 10_000,
      maxLines: 5,
    });
    expect(res.stdout).toBe("y\ny\ny\ny\ny\n");
  });

  test("a child that exits without reading stdin does not crash the run", async () => {
    const res = await runTool("true", [], {
      signal: never(),
      stdin: "x".repeat(5_000_000),
      timeoutMs: 5000,
    });
    expect(res.code).toBe(0);
  });

  test("a child that writes a lot before reading stdin completes", async () => {
    const res = await runTool("sh", ["-c", "head -c 3000000 /dev/zero; wc -c"], {
      signal: never(),
      stdin: "x".repeat(3_000_000),
      timeoutMs: 5000,
    });
    expect(res.stdout.length).toBeGreaterThan(3_000_000);
    expect(res.stdout.trim().endsWith("3000000")).toBe(true);
  });

  test("background processes left by a successful exit are killed", async () => {
    const started = Date.now();
    await runTool("sh", ["-c", "sleep 3 & exit 0"], { signal: never(), timeoutMs: 10_000 });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("an already aborted signal never spawns", async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(runTool("cat", [], { signal: ctl.signal, timeoutMs: 5000 })).rejects.toThrow();
  });
});

describe("jsonLines", () => {
  const schema = z.object({ a: z.number() });

  test("skips blank lines", () => {
    expect(jsonLines('{"a":1}\n\n  \n{"a":2}\n', schema)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  test("rejects invalid JSON and schema mismatches", () => {
    expect(() => jsonLines('{"a":1}\nnot json\n', schema)).toThrow(/line 2/);
    expect(() => jsonLines('{"a":"x"}\n', schema)).toThrow(ToolError);
  });
});
