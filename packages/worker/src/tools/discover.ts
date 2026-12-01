import type { Capability } from "@willy/shared";
import { runTool } from "./spawn";

type Env = Record<string, string | undefined>;

interface ToolSpec {
  capability: Capability;
  bin: string;
  versionFlag: string;
  accepts: (output: string) => boolean;
}

const PROBE_TIMEOUT_MS = 5000;

const projectDiscovery = (output: string) =>
  /projectdiscovery/i.test(output) || /Current Version/.test(output);

const TOOLS: ToolSpec[] = [
  { capability: "tool:httpx", bin: "httpx", versionFlag: "-version", accepts: projectDiscovery },
  { capability: "tool:dnsx", bin: "dnsx", versionFlag: "-version", accepts: projectDiscovery },
  {
    capability: "tool:subfinder",
    bin: "subfinder",
    versionFlag: "-version",
    accepts: projectDiscovery,
  },
  {
    capability: "tool:trafilatura",
    bin: "willy-trafilatura",
    versionFlag: "--version",
    accepts: () => true,
  },
];

async function probe(tool: ToolSpec, env: Env): Promise<boolean> {
  const path = Bun.which(tool.bin, { PATH: env.PATH ?? "" });
  if (!path) return false;
  try {
    const { stdout, stderr } = await runTool(path, [tool.versionFlag], {
      signal: new AbortController().signal,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    return tool.accepts(`${stdout}\n${stderr}`);
  } catch {
    return false;
  }
}

/** Capabilities this machine can offer: working tools on PATH, `cred:github` with a token, and `net`. */
export async function discoverTools(env: Env): Promise<Capability[]> {
  const found = await Promise.all(
    TOOLS.map(async (t) => ((await probe(t, env)) ? t.capability : null)),
  );
  const caps = found.filter((c): c is Capability => c !== null);
  if (env.WILLY_GITHUB_TOKEN) caps.push("cred:github");
  caps.push("net");
  return caps;
}
