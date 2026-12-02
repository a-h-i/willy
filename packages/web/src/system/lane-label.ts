const LANE_NAMES: Record<string, string> = {
  deterministic: "deterministic",
  local_llm: "local LLM",
  remote_llm: "remote LLM",
  metered_api: "metered API",
};

/** The lane's display name, or the name as sent when it is unknown. */
export const laneName = (lane: string) => LANE_NAMES[lane] ?? lane;

/** A lane with its limit, "local LLM 1"; a limit of 0 reads "off". */
export const laneLabel = (lane: string, limit: number) =>
  `${laneName(lane)} ${limit === 0 ? "off" : limit}`;
