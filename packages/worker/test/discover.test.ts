import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { discoverTools } from "../src/tools/discover";

const fixtures = join(import.meta.dir, "fixtures");

describe("discoverTools", () => {
  test("lists only tools found on PATH, plus net", async () => {
    const { capabilities, missing } = await discoverTools({ PATH: join(fixtures, "bin") });
    expect(capabilities).toEqual(["tool:dnsx", "net"]);
    expect(missing).toEqual(["httpx", "subfinder", "willy-trafilatura"]);
  });

  test("a tool that is not ProjectDiscovery's httpx is not advertised", async () => {
    const { capabilities, missing } = await discoverTools({ PATH: join(fixtures, "pybin") });
    expect(capabilities).toEqual(["net"]);
    expect(missing).toContain("httpx");
  });

  test("a github token adds cred:github", async () => {
    const { capabilities } = await discoverTools({ PATH: "", WILLY_GITHUB_TOKEN: "t" });
    expect(capabilities).toEqual(["cred:github", "net"]);
  });
});
