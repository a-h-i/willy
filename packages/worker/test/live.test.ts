import { describe, expect, test } from "bun:test";
import { runTool } from "../src/tools/spawn";

const live = process.env.WILLY_LIVE_TESTS === "1";
const signal = new AbortController().signal;

describe("pinned tools (WILLY_LIVE_TESTS=1)", () => {
  const tools: [string, string][] = [
    ["httpx", "-version"],
    ["dnsx", "-version"],
    ["subfinder", "-version"],
    ["willy-trafilatura", "--version"],
  ];
  for (const [bin, flag] of tools) {
    test.skipIf(!live)(`${bin} reports a version`, async () => {
      const { stdout, stderr } = await runTool(bin, [flag], { signal, timeoutMs: 30_000 });
      expect(`${stdout}${stderr}`).toMatch(/\d+\.\d+/);
    });
  }

  test.skipIf(!live)("trafilatura extracts text from HTML", async () => {
    const html =
      "<html><head><title>Hi</title></head><body><article><p>Hello world, a paragraph about security and trust.</p></article></body></html>";
    const { stdout } = await runTool("willy-trafilatura", [], {
      signal,
      stdin: html,
      timeoutMs: 30_000,
    });
    const out = JSON.parse(stdout);
    expect(out.title).toBe("Hi");
    expect(out.text).toContain("Hello world");
  });
});
