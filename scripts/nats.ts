import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { webOrigin } from "../packages/api/src/config";
import {
  accountPublicKey,
  liveCookieName,
  type NatsKeys,
  natsConfig,
  newNatsKeys,
  publicKey,
} from "../packages/api/src/live/keys";

type Env = Record<string, string | undefined>;

const KEY_FILES: Record<keyof NatsKeys, string> = {
  operatorSeed: "operator.nk",
  systemAccountSeed: "system.nk",
  accountSeed: "account.nk",
  signingSeed: "signing.nk",
};
const HEALTH_ATTEMPTS = 60;

/** The seeds in `dir` (each file mode 0600), made when any is missing or when `force` is set. */
export function ensureNatsKeys(dir: string, force: boolean): NatsKeys {
  const entries = Object.entries(KEY_FILES) as [keyof NatsKeys, string][];
  const complete = entries.every(([, file]) => existsSync(join(dir, file)));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  if (complete && !force) {
    return Object.fromEntries(
      entries.map(([name, file]) => {
        chmodSync(join(dir, file), 0o600);
        return [name, readFileSync(join(dir, file), "utf8").trim()];
      }),
    ) as unknown as NatsKeys;
  }
  const keys = newNatsKeys();
  for (const [name, file] of entries) {
    writeFileSync(join(dir, file), `${keys[name]}\n`, { mode: 0o600 });
    chmodSync(join(dir, file), 0o600);
  }
  return keys;
}

/** Makes `envFile` (mode 0600) hold the NATS variables: URLs only where missing, the seed and account always from `keys`. */
export function ensureNatsEnv(envFile: string, keys: NatsKeys, env: Env): void {
  const text = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  const lines = text === "" ? [] : text.replace(/\n$/, "").split("\n");
  const missingOnly: [string, string][] = [
    ["WILLY_NATS_URL", `nats://127.0.0.1:${env.WILLY_NATS_PORT || 55436}`],
    ["WILLY_NATS_WS_URL", `ws://127.0.0.1:${env.WILLY_NATS_WS_PORT || 55437}`],
  ];
  const fromKeys: [string, string][] = [
    ["WILLY_NATS_SIGNING_SEED", keys.signingSeed],
    ["WILLY_NATS_ACCOUNT", accountPublicKey(keys)],
  ];
  let changed = false;
  const set = (name: string, value: string, overwrite: boolean) => {
    const at = lines.findIndex((line) => line.startsWith(`${name}=`));
    const current = at >= 0 ? (lines[at] as string).slice(name.length + 1).trim() : "";
    if (current === value || (current && !overwrite)) return;
    if (at >= 0) lines[at] = `${name}=${value}`;
    else lines.push(`${name}=${value}`);
    changed = true;
  };
  for (const [name, value] of missingOnly) set(name, value, false);
  for (const [name, value] of fromKeys) set(name, value, true);
  if (changed) {
    writeFileSync(`${envFile}.tmp`, `${lines.join("\n")}\n`, { mode: 0o600 });
    renameSync(`${envFile}.tmp`, envFile);
  }
  chmodSync(envFile, 0o600);
}

/** Writes `nats/keys/`, `nats/nats.conf` (only when its keys, origin or cookie differ) and the NATS lines of `.env.local` under `root`. */
export async function prepareNats(
  root: string,
  opts: { force: boolean; env: Env },
): Promise<{ keys: NatsKeys; configChanged: boolean }> {
  const keys = ensureNatsKeys(join(root, "nats/keys"), opts.force);
  const origin = webOrigin(opts.env);
  const cookieName = liveCookieName(origin);
  const inputs = `# inputs: ${[...Object.values(keys).map(publicKey), origin, cookieName].join(" ")}\n`;
  const confFile = join(root, "nats/nats.conf");
  const current = existsSync(confFile) ? readFileSync(confFile, "utf8") : "";
  const configChanged = !current.startsWith(inputs);
  // Written in place: compose bind-mounts this one file, so it must keep its inode.
  if (configChanged) {
    writeFileSync(confFile, inputs + (await natsConfig(keys, { webOrigin: origin, cookieName })), {
      mode: 0o644,
    });
  }
  ensureNatsEnv(join(root, ".env.local"), keys, opts.env);
  return { keys, configChanged };
}

async function waitHealthy(env: Env): Promise<boolean> {
  const url = `http://127.0.0.1:${env.WILLY_NATS_MONITOR_PORT || 55438}/healthz`;
  for (let i = 0; i < HEALTH_ATTEMPTS; i++) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(1_000) })
      .then((res) => res.ok)
      .catch(() => false);
    if (ok) return true;
    await Bun.sleep(1_000);
  }
  return false;
}

if (import.meta.main) {
  const root = new URL("..", import.meta.url).pathname;
  const { configChanged } = await prepareNats(root, {
    force: process.argv.includes("--force"),
    env: process.env,
  });
  if (process.argv.includes("--config-only")) process.exit(0);
  const up = Bun.spawnSync(
    [
      "docker",
      "compose",
      "--profile",
      "nats",
      "up",
      "-d",
      "--wait",
      ...(configChanged ? ["--force-recreate"] : []),
      "nats",
    ],
    { cwd: root, stdout: "inherit", stderr: "inherit" },
  );
  if (up.exitCode !== 0) process.exit(up.exitCode || 1);
  if (!(await waitHealthy(process.env))) {
    console.error("nats did not report healthy");
    process.exit(1);
  }
  console.log("nats ready");
}
