import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { memoProbe, probeBinary } from "../src/tools/probe";

const fixtures = join(import.meta.dir, "fixtures");

describe("probeBinary", () => {
  test("a binary found on PATH that answers its version command is present", async () => {
    const env = { PATH: join(fixtures, "bin") };
    expect(await probeBinary("dnsx", env)).toBe(true);
    expect(await probeBinary("httpx", env)).toBe(false);
    expect(await probeBinary("subfinder", env)).toBe(false);
    expect(await probeBinary("willy-trafilatura", env)).toBe(false);
  });

  test("a tool that is not ProjectDiscovery's httpx is not present", async () => {
    expect(await probeBinary("httpx", { PATH: join(fixtures, "pybin") })).toBe(false);
  });

  test("a name that is not a known binary is not present", async () => {
    expect(await probeBinary("cat", { PATH: "/usr/bin:/bin" })).toBe(false);
  });
});

describe("memoProbe", () => {
  test("asks about each binary once", async () => {
    const asked: string[] = [];
    const probe = memoProbe(async (bin) => {
      asked.push(bin);
      return bin === "dnsx";
    });
    expect(await Promise.all([probe("dnsx"), probe("dnsx"), probe("httpx")])).toEqual([
      true,
      true,
      false,
    ]);
    expect(asked).toEqual(["dnsx", "httpx"]);
  });
});
