import { type Capability, LlmTaskSchema, llmTaskRequirement } from "@willy/shared";

export const LANES = ["deterministic", "local_llm", "remote_llm", "metered_api"] as const;
export type LaneName = (typeof LANES)[number];
export type LaneLimits = Record<LaneName, number>;

export const LANE_ENV: Record<LaneName, string> = {
  deterministic: "WILLY_WORKER_DETERMINISTIC_MAX_PARALLEL",
  local_llm: "WILLY_WORKER_LOCAL_LLM_MAX_PARALLEL",
  remote_llm: "WILLY_WORKER_REMOTE_LLM_MAX_PARALLEL",
  metered_api: "WILLY_WORKER_METERED_API_MAX_PARALLEL",
};

export const LANE_DEFAULTS: Readonly<LaneLimits> = Object.freeze({
  deterministic: 10,
  local_llm: 1,
  remote_llm: 2,
  metered_api: 4,
});

/** LLM providers that run on the worker's own hardware; every other `llm:<provider>` capability runs in `remote_llm`. */
export const LOCAL_LLM_PROVIDERS: ReadonlySet<string> = new Set(["ollama"]);

export const UNLIMITED = 500;

const LLM_TASK_REQUIREMENTS = new Set<string>(LlmTaskSchema.options.map(llmTaskRequirement));

/** Resolves each lane's limit: empty is the default, -1 is UNLIMITED, 0 is off. */
export function parseLaneLimits(env: Record<string, string | undefined>): LaneLimits {
  const limits = { ...LANE_DEFAULTS };
  for (const lane of LANES) {
    const raw = env[LANE_ENV[lane]];
    if (raw === undefined || raw.trim() === "") continue;
    const value = Number(raw);
    if (!/^-?\d+$/.test(raw) || value < -1) {
      throw new Error(`${LANE_ENV[lane]} must be an integer: -1 (unlimited), 0 (off) or a limit`);
    }
    limits[lane] = value === -1 ? UNLIMITED : value;
  }
  return limits;
}

export function laneOf(capability: Capability): LaneName {
  if (capability.startsWith("cred:") || capability.startsWith("search:")) return "metered_api";
  if (capability.startsWith("llm:")) {
    const provider = capability.split(":")[1] ?? "";
    return LOCAL_LLM_PROVIDERS.has(provider) ? "local_llm" : "remote_llm";
  }
  return "deterministic";
}

export interface LanePlan {
  declared: Capability[];
  lanes: { lane: LaneName; limit: number; capabilities: Capability[] }[];
}

export function planLanes(capabilities: Capability[], limits: LaneLimits): LanePlan {
  const lanes = LANES.map((lane) => ({
    lane,
    limit: limits[lane],
    capabilities: limits[lane] > 0 ? capabilities.filter((c) => laneOf(c) === lane) : [],
  }));
  const deterministic = capabilities.filter((c) => laneOf(c) === "deterministic");
  const running = lanes.filter((l) => l.lane !== "deterministic").flatMap((l) => l.capabilities);
  return { declared: [...deterministic, ...running], lanes };
}

export function laneClaim(
  plan: LanePlan,
  lane: LaneName,
  isHidden: (c: Capability) => boolean,
): { want: Capability[]; with: Capability[] } {
  const own = plan.lanes.find((l) => l.lane === lane)?.capabilities ?? [];
  const support =
    lane === "deterministic" ? [] : plan.declared.filter((c) => laneOf(c) === "deterministic");
  return { want: own.filter((c) => !isHidden(c)), with: support.filter((c) => !isHidden(c)) };
}

/** The non-deterministic classes a job's requirements name: a lane, or `llm` for an `llm:<task>` requirement. */
export function spanningLanes(requires: Capability[]): Set<string> {
  const classes = new Set<string>();
  for (const c of requires) {
    if (LLM_TASK_REQUIREMENTS.has(c)) classes.add("llm");
    else if (laneOf(c) !== "deterministic") classes.add(laneOf(c));
  }
  return classes;
}
