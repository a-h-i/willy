import { runTool } from "./spawn";

type Env = Record<string, string | undefined>;

/** Whether the named binary is installed and is the expected tool. */
export type Probe = (bin: string) => Promise<boolean>;

interface Spec {
  versionFlag: string;
  accepts: (output: string) => boolean;
}

const PROBE_TIMEOUT_MS = 5000;

const projectDiscovery: Spec = {
  versionFlag: "-version",
  accepts: (output) => /projectdiscovery/i.test(output) || /Current Version/.test(output),
};

const SPECS: Record<string, Spec> = {
  httpx: projectDiscovery,
  dnsx: projectDiscovery,
  subfinder: projectDiscovery,
  "willy-trafilatura": { versionFlag: "--version", accepts: () => true },
};

/** Runs the binary's version command from `env`'s PATH; an unknown, missing or different tool is false. */
export async function probeBinary(bin: string, env: Env = process.env): Promise<boolean> {
  const spec = SPECS[bin];
  const path = spec && Bun.which(bin, { PATH: env.PATH ?? "" });
  if (!spec || !path) return false;
  try {
    const { stdout, stderr } = await runTool(path, [spec.versionFlag], {
      signal: new AbortController().signal,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    return spec.accepts(`${stdout}\n${stderr}`);
  } catch {
    return false;
  }
}

/** A probe that runs each binary once and remembers the answer. */
export function memoProbe(probe: Probe): Probe {
  const answers = new Map<string, Promise<boolean>>();
  return (bin) => {
    let answer = answers.get(bin);
    if (!answer) {
      answer = probe(bin);
      answers.set(bin, answer);
    }
    return answer;
  };
}
