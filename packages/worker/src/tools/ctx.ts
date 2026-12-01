import { runTool } from "./spawn";

export type ToolRunner = typeof runTool;

export interface ToolCtx {
  signal: AbortSignal;
  log: (msg: string) => void;
  run?: ToolRunner;
}

export const runnerOf = (ctx: ToolCtx): ToolRunner => ctx.run ?? runTool;
