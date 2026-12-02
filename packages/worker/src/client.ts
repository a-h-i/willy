import type { AppType } from "@willy/api/app";
import {
  type BasePrompt,
  type Capability,
  type ClaimedJob,
  ClaimedJobSchema,
  type HeartbeatResponse,
  HeartbeatResponseSchema,
  type WorkerReport,
} from "@willy/shared";
import { hc } from "hono/client";
import { z } from "zod";

export class UnauthorizedError extends Error {}
export class LeaseLostError extends Error {}
export class ApiUnavailableError extends Error {}
export class ResultRejectedError extends Error {}
export class ReleaseUnsupportedError extends Error {}

interface Reply {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export class ApiClient {
  private readonly api: ReturnType<typeof hc<AppType>>;

  constructor(baseUrl: string, token: string, doFetch: typeof fetch = fetch) {
    this.api = hc<AppType>(baseUrl, {
      headers: { authorization: `Bearer ${token}` },
      fetch: doFetch,
    });
  }

  async claim(
    capabilities: Capability[],
    max: number,
    waitSeconds: number,
    signal?: AbortSignal,
    prompts: BasePrompt[] = [],
  ): Promise<ClaimedJob[]> {
    const res = await this.send(
      "/jobs/claim",
      () =>
        this.api.jobs.claim.$post(
          { json: { capabilities, max, waitSeconds, prompts } },
          { init: { signal } },
        ),
      signal,
    );
    return z.array(ClaimedJobSchema).parse(await res.json());
  }

  async heartbeat(id: string, leaseToken: string, timeoutMs: number): Promise<HeartbeatResponse> {
    const res = await this.send("/jobs/:id/heartbeat", () =>
      this.api.jobs[":id"].heartbeat.$post(
        { param: { id }, json: { leaseToken } },
        { init: { signal: AbortSignal.timeout(timeoutMs) } },
      ),
    );
    return HeartbeatResponseSchema.parse(await res.json());
  }

  async result(id: string, leaseToken: string, result: unknown): Promise<void> {
    await this.send("/jobs/:id/result", () =>
      this.api.jobs[":id"].result.$post({ param: { id }, json: { leaseToken, result } }),
    );
  }

  async fail(id: string, leaseToken: string, error: string): Promise<void> {
    await this.send("/jobs/:id/fail", () =>
      this.api.jobs[":id"].fail.$post({ param: { id }, json: { leaseToken, error } }),
    );
  }

  async release(id: string, leaseToken: string, reason: string): Promise<void> {
    await this.send("/jobs/:id/release", () =>
      this.api.jobs[":id"].release.$post({ param: { id }, json: { leaseToken, reason } }),
    );
  }

  async report(report: WorkerReport, signal?: AbortSignal): Promise<void> {
    await this.send(
      "/workers/report",
      () => this.api.workers.report.$post({ json: report }, { init: { signal } }),
      signal,
    );
  }

  private async send<R extends Reply>(
    path: string,
    call: () => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R> {
    let res: R;
    try {
      res = await call();
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ApiUnavailableError(`request to ${path} failed`, { cause: err });
    }
    if (res.ok) return res;
    if (path.endsWith("/release") && [401, 403, 404].includes(res.status)) {
      throw new ReleaseUnsupportedError(`${path} returned ${res.status}`);
    }
    if (res.status === 401) throw new UnauthorizedError("worker token rejected");
    if (res.status === 409) throw new LeaseLostError("lease lost");
    if (res.status === 422 || (res.status === 500 && path.endsWith("/result"))) {
      throw new ResultRejectedError(`result rejected (${res.status}): ${await res.text()}`);
    }
    if (res.status >= 500) throw new ApiUnavailableError(`${path} returned ${res.status}`);
    throw new Error(`${path} returned ${res.status}: ${await res.text()}`);
  }
}
