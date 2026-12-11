import { existsSync, readFileSync } from "node:fs";

export type Runner = (cmd: string[]) => Promise<string>;
export type Decision = { action: "start" } | { action: "reuse"; from: string };

const WORKING_DIR_LABEL = "com.docker.compose.project.working_dir";

export const SERVICE_KEYS: Record<string, string[]> = {
  db: [],
  storage: [
    "WILLY_S3_RPC_SECRET",
    "WILLY_S3_ADMIN_TOKEN",
    "WILLY_S3_ACCESS_KEY_ID",
    "WILLY_S3_SECRET_ACCESS_KEY",
    "WILLY_S3_BUCKET",
  ],
  nats: ["WILLY_NATS_SIGNING_SEED", "WILLY_NATS_ACCOUNT"],
};

const trimSlash = (dir: string) => dir.replace(/\/+$/, "");

function envValues(file: string): Record<string, string> {
  if (!existsSync(file)) return {};
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) values[line.slice(0, at)] = line.slice(at + 1).trim();
  }
  return values;
}

/** Reuse a service running from another checkout (refusing when its keys differ from this checkout's); otherwise start it as usual. */
export async function decideService(service: string, root: string, run: Runner): Promise<Decision> {
  const profile = service === "db" ? [] : ["--profile", service];
  const id = (
    await run(["docker", "compose", ...profile, "ps", "--status", "running", "-q", service])
  )
    .trim()
    .split("\n")[0];
  if (!id) return { action: "start" };
  const from = trimSlash(
    (
      await run(["docker", "inspect", "-f", `{{index .Config.Labels "${WORKING_DIR_LABEL}"}}`, id])
    ).trim(),
  );
  if (!from || from === trimSlash(root)) return { action: "start" };
  const theirs = envValues(`${from}/.env.local`);
  const ours = envValues(`${trimSlash(root)}/.env.local`);
  const keys = SERVICE_KEYS[service] ?? [];
  if (keys.every((key) => ours[key] && ours[key] === theirs[key])) return { action: "reuse", from };
  throw new Error(
    `${service} is running from ${from} and this checkout's .env.local has other ${service} keys: copy the ${keys.join(", ")} lines from ${from}/.env.local into ${trimSlash(root)}/.env.local, or stop it from that checkout with docker compose --profile ${service} stop ${service}`,
  );
}

export async function dockerRunner(cmd: string[], cwd: string): Promise<string> {
  const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed: ${err.trim()}`);
  return out;
}
