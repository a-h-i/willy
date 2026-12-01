import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { discoverTools } from "../src/tools/discover";

const fixtures = join(import.meta.dir, "fixtures");

describe("discoverTools", () => {
  test("lists only tools found on PATH, plus net", async () => {
    const caps = await discoverTools({ PATH: join(fixtures, "bin") });
    expect(caps).toEqual(["tool:dnsx", "net"]);
  });

  test("a tool that is not ProjectDiscovery's httpx is not advertised", async () => {
    const caps = await discoverTools({ PATH: join(fixtures, "pybin") });
    expect(caps).toEqual(["net"]);
  });

  test("a github token adds cred:github", async () => {
    const caps = await discoverTools({ PATH: "", WILLY_GITHUB_TOKEN: "t" });
    expect(caps).toEqual(["cred:github", "net"]);
  });
});
