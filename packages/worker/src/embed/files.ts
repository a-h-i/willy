import { randomBytes } from "node:crypto";
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { EmbedModel } from "@willy/shared";
import { politeFetch } from "../net/http";

export interface EnsureCtx {
  signal: AbortSignal;
  log: (msg: string) => void;
  fetch?: typeof fetch;
  spacingMs?: number;
}

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000;

async function sha256Of(path: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  for await (const chunk of Bun.file(path).stream()) hasher.update(chunk);
  return hasher.digest("hex");
}

async function hasValidFile(
  path: string,
  file: { sha256: string; bytes: number },
): Promise<boolean> {
  const local = Bun.file(path);
  if (!(await local.exists()) || local.size !== file.bytes) return false;
  return (await sha256Of(path)) === file.sha256;
}

async function download(
  url: string,
  target: string,
  file: { sha256: string; bytes: number },
  ctx: EnsureCtx,
) {
  const res = await politeFetch(url, {
    signal: ctx.signal,
    fetch: ctx.fetch,
    spacingMs: ctx.spacingMs,
    timeoutMs: DOWNLOAD_TIMEOUT_MS,
  });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`downloading ${url} answered ${res.status}`);
  }
  const temp = `${target}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await Bun.write(temp, res);
    if (Bun.file(temp).size !== file.bytes) throw new Error(`${url} has the wrong size`);
    const actual = await sha256Of(temp);
    if (actual !== file.sha256)
      throw new Error(`${url} has sha256 ${actual}, expected ${file.sha256}`);
    await rename(temp, target);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
}

/** Removes the partial downloads in `dir` untouched for longer than a download may take, which only a crashed worker leaves. */
async function removePartials(dir: string, now = Date.now()): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names.filter((n) => n.endsWith(".tmp"))) {
    const path = join(dir, name);
    const modified = await stat(path).then(
      (s) => s.mtimeMs,
      () => now,
    );
    if (now - modified > DOWNLOAD_TIMEOUT_MS) await rm(path, { force: true });
  }
}

/** The local path of each of the model's files, downloading the missing or corrupt ones after removing partial downloads. */
export async function ensureModelFiles(
  cacheDir: string,
  model: EmbedModel,
  ctx: EnsureCtx,
): Promise<Record<string, string>> {
  const paths: Record<string, string> = {};
  for (const [name, file] of Object.entries(model.files)) {
    const target = join(cacheDir, model.name, model.revision, name);
    paths[name] = target;
    if (await hasValidFile(target, file)) continue;
    await mkdir(dirname(target), { recursive: true });
    await removePartials(dirname(target));
    ctx.log(`downloading ${name} of ${model.repo}`);
    await download(
      `https://huggingface.co/${model.repo}/resolve/${model.revision}/${name}`,
      target,
      file,
      ctx,
    );
  }
  return paths;
}
