import type { z } from "zod";

export class ToolError extends Error {
  constructor(
    message: string,
    readonly code: number | null = null,
    readonly stderr = "",
  ) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolOptions {
  signal: AbortSignal;
  stdin?: string;
  timeoutMs: number;
  maxOutputBytes?: number;
}

export interface ToolResult {
  stdout: string;
  stderr: string;
  code: number;
}

const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const STDERR_TAIL_CHARS = 500;

const stderrTail = (stderr: string) => stderr.trim().slice(-STDERR_TAIL_CHARS);

/** Runs a tool in its own process group; abort, timeout or too much output kills the whole group. */
export async function runTool(cmd: string, args: string[], opts: ToolOptions): Promise<ToolResult> {
  opts.signal.throwIfAborted();
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const proc = Bun.spawn([cmd, ...args], {
    stdin: opts.stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const killGroup = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      proc.kill("SIGKILL");
    }
  };

  let failure: Error | undefined;
  let fail!: (err: Error) => void;
  const failed = new Promise<never>((_, reject) => {
    fail = (err) => {
      failure ??= err;
      killGroup();
      reject(failure);
    };
  });
  failed.catch(() => {});
  const onAbort = () =>
    fail(opts.signal.reason instanceof Error ? opts.signal.reason : new Error("aborted"));
  opts.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => fail(new ToolError(`${cmd} timed out after ${opts.timeoutMs} ms`)),
    opts.timeoutMs,
  );

  let total = 0;
  const collect = async (stream: ReadableStream<Uint8Array>) => {
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(new ToolError(`${cmd} produced more than ${maxBytes} bytes of output`));
        break;
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
  };

  try {
    if (opts.stdin !== undefined) {
      try {
        proc.stdin?.write(opts.stdin);
        await proc.stdin?.end();
      } catch {
        // the child may exit without reading stdin; its exit code decides the outcome
      }
    }
    const output = Promise.all([collect(proc.stdout), collect(proc.stderr)]);
    output.catch(() => {});
    const code = await Promise.race([proc.exited, failed]);
    killGroup();
    const [stdout, stderr] = await Promise.race([output, failed]);
    if (code !== 0) {
      throw new ToolError(`${cmd} exited with code ${code}: ${stderrTail(stderr)}`, code, stderr);
    }
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener("abort", onAbort);
    killGroup();
  }
}

/** Parses JSON Lines, skipping blank lines; an invalid line throws. */
export function jsonLines<T>(stdout: string, schema: z.ZodType<T>): T[] {
  const out: T[] = [];
  const lines = stdout.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") continue;
    try {
      out.push(schema.parse(JSON.parse(line)));
    } catch (err) {
      throw new ToolError(
        `invalid JSON line ${i + 1}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }
  return out;
}
