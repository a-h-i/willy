/** The node types in the palette, by group and in order. */
export const PALETTE_GROUPS: { group: string; types: string[] }[] = [
  { group: "Start", types: ["click", "cron", "subscribe"] },
  { group: "Find", types: ["source", "manual", "intake"] },
  { group: "Steps", types: ["tool", "llm", "fit"] },
  { group: "Decide", types: ["branch", "rule", "rank", "approval"] },
  { group: "Act", types: ["readiness", "broadcast", "leader_contacts", "output"] },
];

/** One line on what each node type does. */
export const TYPE_HELP: Record<string, string> = {
  click: "Starts a run when a person presses Run now.",
  cron: "Starts a run every N minutes.",
  subscribe: "Starts a run for each entity another pipeline's output emits.",
  source: "Calls a source tool; new companies start the subscribed pipelines.",
  manual: "Adds the domains a person pastes.",
  intake: "Picks existing companies by their findings and times.",
  tool: "Calls a tool a worker offers; its findings become evidence.",
  llm: "Asks a model; the answer maps to findings.",
  fit: "Judges how well the company fits one service.",
  branch: "Takes the true or the false edge by a CEL condition.",
  rule: "Gives points or disqualifies by a CEL condition.",
  rank: "Combines fit scores and rule points per service.",
  approval: "Holds the run until a person decides.",
  readiness: "Writes the readiness the Ready board reads.",
  broadcast: "Publishes an event on NATS.",
  leader_contacts: "Adds contacts for the company's leaders.",
  output: "Emits the company to pipelines that subscribe.",
};
