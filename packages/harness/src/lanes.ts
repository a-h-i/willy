export const LANES = ["deterministic", "local_llm", "remote_llm", "metered_api"] as const;
export type LaneName = (typeof LANES)[number];
export type LaneLimits = Record<LaneName, number>;

/** LLM providers that run on the worker's own hardware; every other `llm:<provider>` capability runs in `remote_llm`. */
const LOCAL_LLM_PROVIDERS: ReadonlySet<string> = new Set(["ollama"]);

/** The lane a capability runs in: a tool's declared lane, an LLM's by provider, otherwise deterministic. */
export function laneOf(capability: string, toolLanes: ReadonlyMap<string, LaneName>): LaneName {
  const toolLane = toolLanes.get(capability);
  if (toolLane) return toolLane;
  if (capability.startsWith("llm:")) {
    const provider = capability.split(":")[1] ?? "";
    return LOCAL_LLM_PROVIDERS.has(provider) ? "local_llm" : "remote_llm";
  }
  return "deterministic";
}

export interface LanePlan {
  declared: string[];
  lanes: { lane: LaneName; limit: number; capabilities: string[] }[];
}

/** Each lane's capabilities (none when the lane is off) and the capabilities declared: those of the enabled lanes and every deterministic one. */
export function planLanes(
  capabilities: string[],
  limits: LaneLimits,
  toolLanes: ReadonlyMap<string, LaneName>,
): LanePlan {
  const lane = (c: string) => laneOf(c, toolLanes);
  const lanes = LANES.map((name) => ({
    lane: name,
    limit: limits[name],
    capabilities: limits[name] > 0 ? capabilities.filter((c) => lane(c) === name) : [],
  }));
  const deterministic = capabilities.filter((c) => lane(c) === "deterministic");
  const running = lanes.filter((l) => l.lane !== "deterministic").flatMap((l) => l.capabilities);
  return { declared: [...deterministic, ...running], lanes };
}

/** A lane's claim: its own capabilities in `want`, every other declared capability in `with`; cooling ones are left out. */
export function laneClaim(
  plan: LanePlan,
  lane: LaneName,
  isHidden: (c: string) => boolean,
): { want: string[]; with: string[] } {
  const own = plan.lanes.find((l) => l.lane === lane)?.capabilities ?? [];
  const others = plan.declared.filter((c) => !own.includes(c));
  return { want: own.filter((c) => !isHidden(c)), with: others.filter((c) => !isHidden(c)) };
}
