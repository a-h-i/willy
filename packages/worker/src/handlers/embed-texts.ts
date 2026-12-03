import {
  EMBED_MODEL,
  type EmbedModel,
  type EmbedTextsPayload,
  embedCapability,
  modelId,
} from "@willy/shared";
import type { Cooldowns } from "../cooldowns";
import { ensureModelFiles } from "../embed/files";
import { loadStaticModel, type StaticModel } from "../embed/static-model";
import { CapabilityUnavailable } from "../quota";

export interface EmbedDeps {
  cacheDir: string;
  model?: EmbedModel;
  fetch?: typeof fetch;
  load?: typeof loadStaticModel;
  /** Lives as long as the worker; the shared load runs under it, not under any one job. */
  signal?: AbortSignal;
  log?: (msg: string) => void;
  cooldowns?: Cooldowns;
}

/** The promise, or a rejection as soon as the signal aborts. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

/** The `embed_texts` handler; the model is downloaded and loaded once, by the first job, and every job meanwhile awaits that load; a failed load makes the capability unavailable, so the job is released, not failed. */
export function createEmbedTexts(deps: EmbedDeps) {
  const model = deps.model ?? EMBED_MODEL;
  const load = deps.load ?? loadStaticModel;
  const capability = embedCapability(model);
  let loading: Promise<StaticModel> | null = null;

  const workerSignal = deps.signal ?? new AbortController().signal;
  const loadOnce = () => {
    if (!loading) {
      const attempt = ensureModelFiles(deps.cacheDir, model, {
        signal: workerSignal,
        log: deps.log ?? (() => {}),
        fetch: deps.fetch,
      })
        .then((files) => load(files, model.dimensions))
        .then(
          (loaded) => {
            deps.cooldowns?.succeeded(capability);
            return loaded;
          },
          (err) => {
            if (loading === attempt) loading = null;
            throw new CapabilityUnavailable(
              capability,
              err instanceof Error ? err.message : String(err),
            );
          },
        );
      loading = attempt;
    }
    return loading;
  };

  return async (
    payload: EmbedTextsPayload,
    ctx: { signal: AbortSignal; log: (msg: string) => void },
  ) => {
    if (payload.model !== modelId(model)) {
      throw new Error(`this worker embeds with ${modelId(model)}, not ${payload.model}`);
    }
    const loaded = await raceAbort(loadOnce(), ctx.signal);
    return { vectors: loaded.embed(payload.texts).map((v) => (v ? Array.from(v) : null)) };
  };
}
