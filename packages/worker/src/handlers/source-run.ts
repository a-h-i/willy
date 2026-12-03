import { JOBS } from "@willy/shared";
import type { z } from "zod";
import type { SourceCtx } from "../plugins/sources/common";
import { discoverHn } from "../plugins/sources/hn";
import { discoverList } from "../plugins/sources/list";
import { discoverTed } from "../plugins/sources/ted";
import { discoverUkCf, discoverUkFts } from "../plugins/sources/uk-ocds";
import { discoverYc } from "../plugins/sources/yc";

type Job = (typeof JOBS)["source_run"];

export async function sourceRun(
  payload: z.infer<Job["payload"]>,
  ctx: SourceCtx,
): Promise<z.infer<Job["result"]>> {
  switch (payload.kind) {
    case "ted":
      return JOBS.source_run.result.parse(await discoverTed(payload.config, payload.since, ctx));
    case "uk_fts":
      return JOBS.source_run.result.parse(await discoverUkFts(payload.config, payload.since, ctx));
    case "uk_cf":
      return JOBS.source_run.result.parse(await discoverUkCf(payload.config, payload.since, ctx));
    case "yc":
      return JOBS.source_run.result.parse({ candidates: await discoverYc(payload.config, ctx) });
    case "hn":
      return JOBS.source_run.result.parse({ candidates: await discoverHn(payload.config, ctx) });
    case "list":
      return JOBS.source_run.result.parse({ candidates: await discoverList(payload.config, ctx) });
  }
}
