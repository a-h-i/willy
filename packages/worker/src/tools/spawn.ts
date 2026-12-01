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
  /** Stops the tool once stdout holds this many lines and returns those lines as a success. */
  maxLines?: number;
}

export interface ToolResult {
  stdout: string;
  stderr: string;
  code: number;
}

const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const STDERR_TAIL_CHARS = 500;

const stderrTail = (stderr: string) => stderr.trim().slice(-STDERR_TAIL_CHARS);

/** Runs a tool in its own process group; abort, timeout, too much output or enough lines kills the whole group. */
export async function runTool(cmd: string, args: string[], opts: ToolOptions): Promise<ToolResult> {
  opts.signal.throwIfAborted();
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const proc = Bun.spawn([cmd, ...args], {
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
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
  let enoughLines = false;
  const collect = async (stream: ReadableStream<Uint8Array>, maxLines?: number) => {
    const chunks: Uint8Array[] = [];
    let lines = 0;
    for await (const chunk of stream) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail(new ToolError(`${cmd} produced more than ${maxBytes} bytes of output`));
        break;
      }
      chunks.push(chunk);
      if (maxLines === undefined) continue;
      lines += chunk.filter((byte) => byte === 0x0a).length;
      if (lines >= maxLines) {
        enoughLines = true;
        killGroup();
        break;
      }
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return enoughLines ? linesUpTo(text, maxLines ?? 0) : text;
  };

  const output = Promise.all([collect(proc.stdout, opts.maxLines), collect(proc.stderr)]);
  output.catch(() => {});

  try {
    const code = await Promise.race([proc.exited, failed]);
    killGroup();
    const [stdout, stderr] = await Promise.race([output, failed]);
    if (code !== 0 && !enoughLines) {
      throw new ToolError(`${cmd} exited with code ${code}: ${stderrTail(stderr)}`, code, stderr);
    }
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
    opts.signal.removeEventListener("abort", onAbort);
    killGroup();
  }
}

/** The first `count` complete lines of a text. */
function linesUpTo(text: string, count: number): string {
  let end = -1;
  for (let i = 0; i < count; i++) {
    end = text.indexOf("\n", end + 1);
    if (end === -1) break;
  }
  return text.slice(0, end + 1);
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
