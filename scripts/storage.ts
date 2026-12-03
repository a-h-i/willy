import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

type Env = Record<string, string | undefined>;

const TEST_BUCKET = "willy-test";
const DEFAULT_WEB_ORIGIN = "http://127.0.0.1:5173";
const ADMIN_TIMEOUT_MS = 5_000;

const hex = (bytes: number) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");

/** The local storage variables and how each is made when missing. */
const storageDefaults = (env: Env): [string, () => string][] => [
  ["WILLY_S3_RPC_SECRET", () => hex(32)],
  ["WILLY_S3_ADMIN_TOKEN", () => hex(24)],
  ["WILLY_S3_ACCESS_KEY_ID", () => `GK${hex(12)}`],
  ["WILLY_S3_SECRET_ACCESS_KEY", () => hex(32)],
  ["WILLY_S3_ENDPOINT", () => `http://127.0.0.1:${env.WILLY_S3_PORT || 55434}`],
  ["WILLY_S3_REGION", () => "garage"],
  ["WILLY_S3_BUCKET", () => "willy"],
];

const envLines = (envFile: string): string[] => {
  const text = existsSync(envFile) ? readFileSync(envFile, "utf8") : "";
  return text === "" ? [] : text.replace(/\n$/, "").split("\n");
};

const lineValue = (lines: string[], name: string): string =>
  lines
    .find((line) => line.startsWith(`${name}=`))
    ?.slice(name.length + 1)
    .trim() ?? "";

/** The local storage variables in `envFile`, or null unless every one is set; never writes. */
export function readStorageEnv(envFile: string): Record<string, string> | null {
  const lines = envLines(envFile);
  const values: Record<string, string> = {};
  for (const [name] of storageDefaults({})) {
    values[name] = lineValue(lines, name);
    if (!values[name]) return null;
  }
  return values;
}

/** Makes sure `envFile` (mode 0600) holds every local storage variable, adding only the missing ones; returns them all. */
export function ensureStorageEnv(envFile: string, env: Env = process.env): Record<string, string> {
  const lines = envLines(envFile);
  const values: Record<string, string> = {};
  let changed = false;
  for (const [name, make] of storageDefaults(env)) {
    const at = lines.findIndex((line) => line.startsWith(`${name}=`));
    const current = lineValue(lines, name);
    if (current) {
      values[name] = current;
      continue;
    }
    values[name] = make();
    const line = `${name}=${values[name]}`;
    if (at >= 0) lines[at] = line;
    else lines.push(line);
    changed = true;
  }
  if (changed) {
    writeFileSync(`${envFile}.tmp`, `${lines.join("\n")}\n`, { mode: 0o600 });
    renameSync(`${envFile}.tmp`, envFile);
  }
  chmodSync(envFile, 0o600);
  return values;
}

/** Calls Garage's admin API; null when it answers 404. */
async function admin(
  base: string,
  token: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown> | null> {
  const res = await fetch(`${base}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(ADMIN_TIMEOUT_MS),
  });
  if (res.status === 404) return null;
  if (!res.ok)
    throw new Error(`garage admin ${path.split("?")[0]}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

/** The id of the bucket with this global alias, or null when there is none. */
async function bucketId(base: string, token: string, alias: string): Promise<string | null> {
  const info = await admin(base, token, `/v2/GetBucketInfo?globalAlias=${alias}`);
  return typeof info?.id === "string" ? info.id : null;
}

async function bootstrap(values: Record<string, string>, env: Env): Promise<void> {
  const base = `http://127.0.0.1:${env.WILLY_S3_ADMIN_PORT || 55435}`;
  const token = values.WILLY_S3_ADMIN_TOKEN as string;
  const keyId = values.WILLY_S3_ACCESS_KEY_ID as string;
  const bucket = values.WILLY_S3_BUCKET as string;

  let id: string | null = null;
  // A fresh node creates its default bucket shortly after it reports healthy.
  for (let i = 0; i < 20 && !id; i++) {
    id = await bucketId(base, token, bucket);
    if (!id) await Bun.sleep(500);
  }
  if (!id) throw new Error(`bucket ${bucket} was not created`);
  const origin = env.WILLY_WEB_ORIGIN || DEFAULT_WEB_ORIGIN;
  await admin(base, token, `/v2/UpdateBucket?id=${id}`, {
    corsRules: [
      {
        AllowedOrigin: [origin],
        AllowedMethod: ["PUT"],
        AllowedHeader: ["*"],
        MaxAgeSeconds: 3600,
      },
    ],
  });

  let testId = await bucketId(base, token, TEST_BUCKET);
  if (!testId) {
    const created = await admin(base, token, "/v2/CreateBucket", { globalAlias: TEST_BUCKET });
    testId = typeof created?.id === "string" ? created.id : null;
    if (!testId) throw new Error(`bucket ${TEST_BUCKET} was not created`);
  }
  await admin(base, token, "/v2/AllowBucketKey", {
    bucketId: testId,
    accessKeyId: keyId,
    permissions: { read: true, write: true, owner: true },
  });
  console.log(
    `object storage ready: ${values.WILLY_S3_ENDPOINT} (bucket ${bucket}, cors ${origin})`,
  );
}

if (import.meta.main) {
  const root = new URL("..", import.meta.url).pathname;
  const values = ensureStorageEnv(`${root}.env.local`);
  const up = Bun.spawnSync(
    ["docker", "compose", "--profile", "storage", "up", "-d", "--wait", "storage"],
    {
      cwd: root,
      env: { ...process.env, ...values },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (up.exitCode !== 0) process.exit(up.exitCode || 1);
  try {
    await bootstrap(values, process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
