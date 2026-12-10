import { LANES, type LaneLimits } from "@willy/harness";

export const LANE_ENV: Record<keyof LaneLimits, string> = {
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

export const UNLIMITED = 500;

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
