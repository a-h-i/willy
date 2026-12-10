import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureStorageEnv, readStorageEnv } from "../../../scripts/storage";
import { loadConfig } from "../src/config";
import { testApp } from "./helpers";
import { memoryStore } from "./memory-store";

const S3_ENV = {
  WILLY_S3_ENDPOINT: "http://127.0.0.1:55434",
  WILLY_S3_BUCKET: "willy",
  WILLY_S3_ACCESS_KEY_ID: "GK0123456789abcdef01234567",
  WILLY_S3_SECRET_ACCESS_KEY: "f".repeat(64),
};

describe("storage config", () => {
  test("config has no storage until endpoint, bucket and both keys are set", () => {
    expect(loadConfig({}).storage).toBeNull();
    for (const name of Object.keys(S3_ENV)) {
      expect(loadConfig({ ...S3_ENV, [name]: undefined }).storage).toBeNull();
      expect(loadConfig({ ...S3_ENV, [name]: "" }).storage).toBeNull();
    }
    expect(loadConfig(S3_ENV).storage).toEqual({
      endpoint: "http://127.0.0.1:55434",
      internalEndpoint: "http://127.0.0.1:55434",
      region: "garage",
      bucket: "willy",
      accessKeyId: "GK0123456789abcdef01234567",
      secretAccessKey: "f".repeat(64),
      virtualHosted: false,
    });
    expect(
      loadConfig({ ...S3_ENV, WILLY_S3_REGION: "fsn1", WILLY_S3_VIRTUAL_HOSTED: "1" }).storage,
    ).toMatchObject({ region: "fsn1", virtualHosted: true });
  });

  test("the API calls the store at WILLY_S3_INTERNAL_ENDPOINT when it is set", () => {
    expect(
      loadConfig({ ...S3_ENV, WILLY_S3_INTERNAL_ENDPOINT: "http://storage:3900" }).storage,
    ).toMatchObject({
      endpoint: "http://127.0.0.1:55434",
      internalEndpoint: "http://storage:3900",
    });
  });
});

describe("storage env file", () => {
  const dir = mkdtempSync(join(tmpdir(), "willy-storage-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("ensureStorageEnv adds the missing values, keeps existing lines and changes nothing on a second run", () => {
    const file = join(dir, ".env.local");
    writeFileSync(file, "WILLY_WORKER_TOKEN=uncle-ben\nWILLY_S3_BUCKET=happy\n");

    const values = ensureStorageEnv(file, {});
    const written = readFileSync(file, "utf8");

    expect(written.startsWith("WILLY_WORKER_TOKEN=uncle-ben\nWILLY_S3_BUCKET=happy\n")).toBe(true);
    expect(values).toEqual({
      WILLY_S3_RPC_SECRET: expect.stringMatching(/^[0-9a-f]{64}$/),
      WILLY_S3_ADMIN_TOKEN: expect.stringMatching(/^[0-9a-f]{48}$/),
      WILLY_S3_ACCESS_KEY_ID: expect.stringMatching(/^GK[0-9a-f]{24}$/),
      WILLY_S3_SECRET_ACCESS_KEY: expect.stringMatching(/^[0-9a-f]{64}$/),
      WILLY_S3_ENDPOINT: "http://127.0.0.1:55434",
      WILLY_S3_REGION: "garage",
      WILLY_S3_BUCKET: "happy",
    });
    for (const [name, value] of Object.entries(values)) {
      expect(written).toContain(`\n${name}=${value}\n`);
    }

    expect(ensureStorageEnv(file, { WILLY_S3_PORT: "55444" })).toEqual(values);
    expect(readFileSync(file, "utf8")).toBe(written);
  });

  test("ensureStorageEnv leaves the env file readable by its owner only, new or existing", () => {
    const created = join(dir, "created.env");
    ensureStorageEnv(created, {});
    expect(statSync(created).mode & 0o777).toBe(0o600);
    const existing = join(dir, "existing.env");
    writeFileSync(existing, "WILLY_WORKER_TOKEN=uncle-ben\n", { mode: 0o644 });
    ensureStorageEnv(existing, {});
    expect(statSync(existing).mode & 0o777).toBe(0o600);
  });

  test("readStorageEnv is null until the file holds every storage value, and writes nothing", () => {
    const file = join(dir, "partial.env");
    expect(readStorageEnv(file)).toBeNull();
    writeFileSync(file, "WILLY_S3_BUCKET=happy\n");
    expect(readStorageEnv(file)).toBeNull();
    expect(readFileSync(file, "utf8")).toBe("WILLY_S3_BUCKET=happy\n");
    const values = ensureStorageEnv(file, {});
    expect(readStorageEnv(file)).toEqual(values);
  });

  test("ensureStorageEnv writes the endpoint for the port in use", () => {
    const file = join(dir, "ported.env");
    expect(ensureStorageEnv(file, { WILLY_S3_PORT: "55444" }).WILLY_S3_ENDPOINT).toBe(
      "http://127.0.0.1:55444",
    );
  });
});

describe("status with storage", () => {
  test("status says attachments false without a store and true with one", async () => {
    const without = await testApp();
    expect(await (await without.anon.request("/auth/status")).json()).toMatchObject({
      attachments: false,
    });
    const withStore = await testApp({ storage: memoryStore() });
    expect(await (await withStore.anon.request("/auth/status")).json()).toMatchObject({
      attachments: true,
    });
  });
});
