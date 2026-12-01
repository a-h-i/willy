import { JOBS } from "@willy/shared";
import type { z } from "zod";
import type { SourceCtx } from "../plugins/sources/common";
import { discoverHn } from "../plugins/sources/hn";
import { discoverList } from "../plugins/sources/list";
import { discoverYc } from "../plugins/sources/yc";

type Job = (typeof JOBS)["source_run"];

export async function sourceRun(
  payload: z.infer<Job["payload"]>,
  ctx: SourceCtx,
): Promise<z.infer<Job["result"]>> {
  const candidates =
    payload.kind === "yc"
      ? await discoverYc(payload.config, ctx)
      : payload.kind === "hn"
        ? await discoverHn(payload.config, ctx)
        : await discoverList(payload.config, ctx);
  return JOBS.source_run.result.parse({ candidates });
}
