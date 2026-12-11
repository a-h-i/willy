import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideService, dockerRunner, type Runner } from "../../../scripts/dev-reuse";

let base: string;
let here: string;
let other: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "willy-dev-"));
  here = join(base, "here");
  other = join(base, "other");
  mkdirSync(here);
  mkdirSync(other);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const NATS = "WILLY_NATS_SIGNING_SEED=seed1\nWILLY_NATS_ACCOUNT=acc1\n";
const write = (dir: string, text: string) => writeFileSync(join(dir, ".env.local"), text);

/** A fake docker: `ps` lists `running` ids, `inspect` answers `startedFrom`. */
function fakeDocker(running: string, startedFrom: string) {
  const calls: string[][] = [];
  const run: Runner = async (cmd) => {
    calls.push(cmd);
    return cmd.includes("ps") ? running : startedFrom;
  };
  return { run, calls };
}

describe("dev reuses running compose services", () => {
  test("a service that is not running is started", async () => {
    const { run } = fakeDocker("", "");
    expect(await decideService("nats", `${here}/`, run)).toEqual({ action: "start" });
  });

  test("a service this checkout started runs today's steps", async () => {
    const { run } = fakeDocker("abc\n", here);
    expect(await decideService("nats", `${here}/`, run)).toEqual({ action: "start" });
  });

  test("another checkout's database is reused whatever its env file holds", async () => {
    const { run } = fakeDocker("abc\n", other);
    expect(await decideService("db", `${here}/`, run)).toEqual({ action: "reuse", from: other });
  });

  test("another checkout's nats is reused when the keys match", async () => {
    write(here, NATS);
    write(other, `${NATS}WILLY_S3_BUCKET=x\n`);
    const { run } = fakeDocker("abc\n", other);
    expect(await decideService("nats", `${here}/`, run)).toEqual({ action: "reuse", from: other });
  });

  test("another checkout's nats with other keys is refused, naming the file to copy", async () => {
    write(here, "WILLY_NATS_SIGNING_SEED=mine\nWILLY_NATS_ACCOUNT=acc1\n");
    write(other, NATS);
    const { run } = fakeDocker("abc\n", other);
    await expect(decideService("nats", `${here}/`, run)).rejects.toThrow(
      `copy the WILLY_NATS_SIGNING_SEED, WILLY_NATS_ACCOUNT lines from ${other}/.env.local`,
    );
  });

  test("another checkout's storage is refused when this checkout has no keys yet", async () => {
    write(
      other,
      "WILLY_S3_RPC_SECRET=a\nWILLY_S3_ADMIN_TOKEN=b\nWILLY_S3_ACCESS_KEY_ID=c\nWILLY_S3_SECRET_ACCESS_KEY=d\nWILLY_S3_BUCKET=willy\n",
    );
    const { run } = fakeDocker("abc\n", other);
    await expect(decideService("storage", `${here}/`, run)).rejects.toThrow(
      /storage is running from/,
    );
  });

  test("the decision only reads: ps and inspect, never up", async () => {
    const { run, calls } = fakeDocker("abc\n", here);
    await decideService("storage", `${here}/`, run);
    expect(calls.map((c) => c.includes("up"))).toEqual([false, false]);
  });

  test("the refusal's stop advice names only the refused service", async () => {
    write(here, "WILLY_S3_BUCKET=mine\n");
    write(other, "WILLY_S3_BUCKET=theirs\n");
    const { run } = fakeDocker("abc\n", other);
    await expect(decideService("storage", `${here}/`, run)).rejects.toThrow(
      "docker compose --profile storage stop storage",
    );
  });

  test("a failed docker command reports what it printed on stderr", async () => {
    await expect(dockerRunner(["cat", "/willy-missing-file"], here)).rejects.toThrow(
      "No such file or directory",
    );
  });
});
