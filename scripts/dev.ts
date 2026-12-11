import { decideService, dockerRunner } from "./dev-reuse";
import { pipe } from "./worker-pool";

const root = new URL("..", import.meta.url).pathname;
const apiUrl = process.env.WILLY_API_URL ?? `http://127.0.0.1:${process.env.WILLY_PORT ?? 8787}`;
const envFile = `${root}.env.local`;
if (process.argv.length > 2) {
  console.error(
    "bun run dev takes no arguments; start job workers with bun run worker or bun run workers",
  );
  process.exit(2);
}

const children: Bun.Subprocess[] = [];
let stopping = false;
let signals = 0;

function stop(code: number): void {
  signals += 1;
  if (signals > 1) {
    for (const child of children) child.kill("SIGKILL");
    process.exit(1);
  }
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 3000).unref();
  Promise.all(children.map((c) => c.exited)).then(() => process.exit(code));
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

process.on("SIGINT", () => stop(0));
process.on("SIGTERM", () => stop(0));

try {
  const service = async (name: string, cmd: string[]) => {
    const decision = await decideService(name, root, (c) => dockerRunner(c, root));
    if (decision.action === "reuse") console.log(`[${name}] already running from ${decision.from}`);
    else await runOnce(name, cmd);
  };
  await service("db", ["docker", "compose", "up", "-d", "--wait", "db"]);
  await service("storage", ["bun", "scripts/storage.ts"]);
  await service("nats", ["bun", "scripts/nats.ts"]);
  start("api", ["bun", "--watch", "packages/api/src/index.ts"], { WILLY_LOG_FORMAT: "pretty" });
  await waitForApi();
  if (stopping) throw new Error("stopped");
  start("background", ["bun", "--watch", "packages/api/src/background.ts"], {
    WILLY_LOG_FORMAT: "pretty",
  });
  await runOnce("token", ["bun", "packages/api/src/dev-worker-token.ts", envFile]);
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
