import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMBED_MODEL, type EmbedModel, embedCapability, modelId } from "@willy/shared";
import { ensureModelFiles } from "../src/embed/files";
import { loadStaticModel } from "../src/embed/static-model";

const FIXTURES = join(import.meta.dir, "fixtures/embed");
const ctx = { signal: new AbortController().signal, log: () => {} };
const NAMES = ["model.safetensors", "tokenizer.json"] as const;

const sha256 = (bytes: Uint8Array) => {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(bytes);
  return hasher.digest("hex");
};

const fixtureBytes = Object.fromEntries(
  await Promise.all(NAMES.map(async (n) => [n, await Bun.file(join(FIXTURES, n)).bytes()])),
) as Record<(typeof NAMES)[number], Uint8Array>;

const fixtureModel: EmbedModel = {
  name: "tiny-test",
  repo: "willy/tiny-test",
  revision: "0123456789abcdef0123456789abcdef01234567",
  dimensions: 4,
  files: Object.fromEntries(
    NAMES.map((n) => [n, { sha256: sha256(fixtureBytes[n]), bytes: fixtureBytes[n].length }]),
  ),
};

/** A fetch serving the fixture files by name and recording every URL requested. */
function hub(overrides: Partial<Record<(typeof NAMES)[number], Uint8Array>> = {}) {
  const requested: string[] = [];
  const impl = async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    const name = NAMES.find((n) => url.endsWith(`/${n}`));
    if (!name) return new Response("not found", { status: 404 });
    return new Response(overrides[name] ?? fixtureBytes[name]);
  };
  return { fetch: impl as unknown as typeof fetch, requested };
}

let cacheDir: string;
beforeEach(async () => {
  cacheDir = await mkdtemp(join(tmpdir(), "willy-embed-"));
});
afterEach(() => rm(cacheDir, { recursive: true, force: true }));

const localFiles = Object.fromEntries(NAMES.map((n) => [n, join(FIXTURES, n)]));
const near = (a: ArrayLike<number> | null, b: number[]) => {
  expect(a).not.toBeNull();
  for (const [i, x] of b.entries()) expect(a?.[i] ?? Number.NaN).toBeCloseTo(x, 5);
};

describe("StaticModel", () => {
  test("a text embeds to the normalised mean of its tokens' rows", async () => {
    const model = await loadStaticModel(localFiles, 4);
    const [vector] = model.embed(["cloud hosting"]);
    near(vector ?? null, [Math.SQRT1_2, Math.SQRT1_2, 0, 0]);
  });

  test("special tokens are not added", async () => {
    const model = await loadStaticModel(localFiles, 4);
    const [single] = model.embed(["cloud"]);
    near(single ?? null, [1, 0, 0, 0]);
  });

  test("a table read in small chunks and cut to fewer columns matches the whole read", async () => {
    const whole = await loadStaticModel(localFiles, 4);
    const chunked = await loadStaticModel(localFiles, 4, 2);
    const texts = ["cloud", "hosting", "web", "cloud ꙮ", "cloud web hosting"];
    expect(chunked.embed(texts)).toEqual(whole.embed(texts));
    const narrow = await loadStaticModel(localFiles, 2, 2);
    const [hosting, web] = narrow.embed(["hosting", "web"]);
    near(hosting ?? null, [0, 1]);
    expect(web).toBeNull();
  });

  test("a text whose ids are all <unk> or ▁ embeds to null; one with a known token and an <unk> does not", async () => {
    const model = await loadStaticModel(localFiles, 4);
    const [unknown, blank, mixed] = model.embed(["ꙮꙮ", "  ", "cloud ꙮ"]);
    expect(unknown).toBeNull();
    expect(blank).toBeNull();
    expect(mixed).not.toBeNull();
    expect(mixed?.[0] ?? 0).toBeGreaterThan(0);
    expect(mixed?.[3] ?? 0).toBeGreaterThan(0);
  });

  test("vectors come back in the payload's order", async () => {
    const model = await loadStaticModel(localFiles, 4);
    const out = model.embed(["web", "ꙮ", "hosting"]);
    near(out[0] ?? null, [0, 0, 1, 0]);
    expect(out[1]).toBeNull();
    near(out[2] ?? null, [0, 1, 0, 0]);
  });
});

describe("ensureModelFiles", () => {
  test("a file with the wrong sha256 is deleted and refused", async () => {
    const bad = hub({ "tokenizer.json": fixtureBytes["tokenizer.json"].map((b) => b ^ 1) });
    await expect(
      ensureModelFiles(cacheDir, fixtureModel, { ...ctx, fetch: bad.fetch, spacingMs: 0 }),
    ).rejects.toThrow("sha256");
    const leftovers = (await readdir(cacheDir, { recursive: true })).filter(
      (f) => f.endsWith("tokenizer.json") || f.endsWith(".tmp"),
    );
    expect(leftovers).toEqual([]);
  });

  test("a partial download left by a crashed worker is removed; a recent one is kept", async () => {
    const dir = join(cacheDir, fixtureModel.name, fixtureModel.revision);
    await mkdir(dir, { recursive: true });
    const stale = join(dir, "model.safetensors.1.aa.tmp");
    const recent = join(dir, "model.safetensors.2.bb.tmp");
    await writeFile(stale, "partial");
    await writeFile(recent, "partial");
    const hourAgo = new Date(Date.now() - 3_600_000);
    await utimes(stale, hourAgo, hourAgo);

    await ensureModelFiles(cacheDir, fixtureModel, { ...ctx, fetch: hub().fetch, spacingMs: 0 });

    const left = (await readdir(dir)).filter((f) => f.endsWith(".tmp"));
    expect(left).toEqual(["model.safetensors.2.bb.tmp"]);
  });

  test("a file of the wrong size is refused", async () => {
    const short = hub({ "tokenizer.json": new TextEncoder().encode("{}") });
    await expect(
      ensureModelFiles(cacheDir, fixtureModel, { ...ctx, fetch: short.fetch, spacingMs: 0 }),
    ).rejects.toThrow("size");
  });

  test("valid cached files are not fetched again", async () => {
    const first = hub();
    await ensureModelFiles(cacheDir, fixtureModel, { ...ctx, fetch: first.fetch, spacingMs: 0 });
    expect(first.requested).toHaveLength(2);
    expect(first.requested[0]).toContain(
      `https://huggingface.co/willy/tiny-test/resolve/${fixtureModel.revision}/`,
    );
    const second = hub();
    const files = await ensureModelFiles(cacheDir, fixtureModel, {
      ...ctx,
      fetch: second.fetch,
      spacingMs: 0,
    });
    expect(second.requested).toEqual([]);
    expect(Object.keys(files).sort()).toEqual([...NAMES]);
  });

  test("a cached file that no longer matches its hash is fetched again", async () => {
    const first = hub();
    const files = await ensureModelFiles(cacheDir, fixtureModel, {
      ...ctx,
      fetch: first.fetch,
      spacingMs: 0,
    });
    await writeFile(files["tokenizer.json"] as string, "corrupt");
    const second = hub();
    await ensureModelFiles(cacheDir, fixtureModel, { ...ctx, fetch: second.fetch, spacingMs: 0 });
    expect(second.requested).toHaveLength(1);
  });
});

test("the pinned model's id and capability name the short revision", () => {
  expect(modelId(EMBED_MODEL)).toBe("potion-multilingual-128M:73908c3438cf");
  expect(embedCapability(EMBED_MODEL)).toBe("embed:potion-multilingual-128m:73908c3438cf");
});
