import type { CelContext } from "@willy/shared/cel";
import type { NodeContext } from "./types";

/** Reads the variables an expression of this node sees. */
export async function celContext(ctx: NodeContext): Promise<CelContext> {
  const [{ findings }, results, identity] = await Promise.all([
    ctx.view(),
    ctx.results(),
    ctx.identity(),
  ]);
  const view = Object.fromEntries(Object.entries(findings).map(([kind, f]) => [kind, f.value]));
  const entity = ctx.entity ? { ...ctx.entity, ...identity } : null;
  const seenAt = Object.fromEntries(
    Object.entries(findings).map(([kind, f]) => [kind, new Date(f.seenAt)]),
  );
  return { entity, view, results, trigger: ctx.trigger, seenAt, now: ctx.now };
}
