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

/** Capabilities this machine can offer (working tools on PATH, `cred:github` with a token, `net`) and the binaries that are missing or not the expected tool. */
export async function discoverTools(
  env: Env,
): Promise<{ capabilities: Capability[]; missing: string[] }> {
  const probed = await Promise.all(TOOLS.map(async (t) => ({ tool: t, ok: await probe(t, env) })));
  const capabilities = probed.filter((p) => p.ok).map((p) => p.tool.capability);
  if (env.WILLY_GITHUB_TOKEN) capabilities.push("cred:github");
  capabilities.push("net");
  return { capabilities, missing: probed.filter((p) => !p.ok).map((p) => p.tool.bin) };
}
