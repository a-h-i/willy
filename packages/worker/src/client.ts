import type { AppType } from "@willy/api/app";
import {
  type RobotsEntry,
  RobotsLookupResponseSchema,
  type RobotsStoreRequest,
} from "@willy/shared";
import {
  type ClaimedJob,
  ClaimedJobSchema,
  type ClaimRequestSchema,
  type HeartbeatResponse,
  HeartbeatResponseSchema,
  type IdentifyRequest,
  type IdentifyResponse,
  IdentifyResponseSchema,
  SESSION_HEADER,
  type WorkerReport,
} from "@willy/shared/engine";
import { hc } from "hono/client";
import { z } from "zod";

export class UnauthorizedError extends Error {}
export class UnsupportedVersionError extends Error {}
export class SessionGoneError extends Error {}
export class LeaseLostError extends Error {}
export class ApiUnavailableError extends Error {}
export class ResultRejectedError extends Error {}

interface Reply {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

const errorCode = (body: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(body);
    const code = (parsed as { error?: unknown } | null)?.error;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
};

export class ApiClient {
  private readonly api: ReturnType<typeof hc<AppType>>;

  constructor(baseUrl: string, token: string, doFetch: typeof fetch = fetch) {
    this.api = hc<AppType>(baseUrl, {
      headers: { authorization: `Bearer ${token}` },
      fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
        doFetch(input, { ...init, redirect: "error" }),
    });
  }

  async identify(body: IdentifyRequest, signal?: AbortSignal): Promise<IdentifyResponse> {
    const res = await this.send(
      "/workers/session",
      () => this.api.workers.session.$post({ json: body }, { init: { signal } }),
      signal,
    );
    return IdentifyResponseSchema.parse(await res.json());
  }

  async claim(
    sessionId: string,
    req: z.input<typeof ClaimRequestSchema>,
    signal?: AbortSignal,
  ): Promise<ClaimedJob[]> {
    const res = await this.send(
      "/workers/session/:id/claim",
      () =>
        this.api.workers.session[":id"].claim.$post(
          { param: { id: sessionId }, json: req },
          { init: { signal } },
        ),
      signal,
    );
    return z.array(ClaimedJobSchema).parse(await res.json());
  }

  async heartbeat(sessionId: string, timeoutMs: number): Promise<HeartbeatResponse> {
    const res = await this.send("/workers/session/:id/heartbeat", () =>
      this.api.workers.session[":id"].heartbeat.$post(
        { param: { id: sessionId } },
        { init: { signal: AbortSignal.timeout(timeoutMs) } },
      ),
    );
    return HeartbeatResponseSchema.parse(await res.json());
  }

  async complete(sessionId: string, id: string, leaseToken: string, result: unknown) {
    await this.send("/jobs/:id/complete", () =>
      this.api.jobs[":id"].complete.$post(
        { param: { id }, json: { leaseToken, result } },
        { headers: { [SESSION_HEADER]: sessionId } },
      ),
    );
  }

  async fail(
    sessionId: string,
    id: string,
    leaseToken: string,
    error: string,
    opts: { retryAt?: Date; final?: boolean } = {},
  ): Promise<void> {
    await this.send("/jobs/:id/fail", () =>
      this.api.jobs[":id"].fail.$post(
        {
          param: { id },
          json: {
            leaseToken,
            error,
            retryAt: opts.retryAt?.toISOString(),
            ...(opts.final && { final: true }),
          },
        },
        { headers: { [SESSION_HEADER]: sessionId } },
      ),
    );
  }

  async release(sessionId: string, id: string, leaseToken: string, reason: string): Promise<void> {
    await this.send("/jobs/:id/release", () =>
      this.api.jobs[":id"].release.$post(
        { param: { id }, json: { leaseToken, reason } },
        { headers: { [SESSION_HEADER]: sessionId } },
      ),
    );
  }

  async report(sessionId: string, report: WorkerReport, signal?: AbortSignal): Promise<void> {
    await this.send(
      "/workers/session/:id/report",
      () =>
        this.api.workers.session[":id"].report.$post(
          { param: { id: sessionId }, json: report },
          { init: { signal } },
        ),
      signal,
    );
  }

  async lookupRobots(origin: string, signal?: AbortSignal): Promise<RobotsEntry | null> {
    const res = await this.send(
      "/workers/robots",
      () => this.api.workers.robots.$get({ query: { origin } }, { init: { signal } }),
      signal,
    );
    return RobotsLookupResponseSchema.parse(await res.json()).robots;
  }

  async storeRobots(req: RobotsStoreRequest, signal?: AbortSignal): Promise<void> {
    await this.send(
      "/workers/robots",
      () => this.api.workers.robots.$post({ json: req }, { init: { signal } }),
      signal,
    );
  }

  async close(sessionId: string, timeoutMs: number): Promise<void> {
    await this.send("/workers/session/:id", () =>
      this.api.workers.session[":id"].$delete(
        { param: { id: sessionId } },
        { init: { signal: AbortSignal.timeout(timeoutMs) } },
      ),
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
    if (res.status === 401) throw new UnauthorizedError("worker token rejected");
    if (res.status === 426) throw new UnsupportedVersionError("protocol version not served");
    if (res.status > 500 || (res.status === 500 && !path.endsWith("/complete"))) {
      throw new ApiUnavailableError(`${path} returned ${res.status}`);
    }
    const body = await res.text();
    const code = errorCode(body);
    if (res.status === 410 || code === "unknown_session" || code === "wrong_phase") {
      throw new SessionGoneError(`${path} returned ${res.status} ${code ?? ""}`.trim());
    }
    if (code === "lease_lost") throw new LeaseLostError("lease lost");
    if (res.status === 422 || res.status === 500) {
      throw new ResultRejectedError(`result rejected (${res.status}): ${body}`);
    }
    throw new Error(`${path} returned ${res.status}: ${body}`);
  }
}
