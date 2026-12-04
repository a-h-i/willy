import { runTool } from "./spawn";

export type ToolRunner = typeof runTool;

export interface ToolCtx {
  signal: AbortSignal;
  log: (msg: string) => void;
  run?: ToolRunner;
  /** The resolv.conf dnsx takes its resolvers from; defaults to /etc/resolv.conf. */
  resolvConf?: string;
}

export const runnerOf = (ctx: ToolCtx): ToolRunner => ctx.run ?? runTool;
