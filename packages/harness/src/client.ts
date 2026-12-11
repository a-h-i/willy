import {
  type ClaimedJob,
  ClaimedJobSchema,
  type ClaimRequest,
  type HeartbeatResponse,
  HeartbeatResponseSchema,
  type HttpTool,
  HttpToolSchema,
  type IdentifyRequest,
  type IdentifyResponse,
  IdentifyResponseSchema,
  SESSION_HEADER,
  type WorkerReport,
} from "@willy/shared/engine";
import { z } from "zod";

export class UnauthorizedError extends Error {}
export class UnsupportedVersionError extends Error {}
export class SessionGoneError extends Error {}
export class LeaseLostError extends Error {}
export class ApiUnavailableError extends Error {}
export class ResultRejectedError extends Error {}

const errorCode = (body: string): string | undefined => {
  try {
    const parsed: unknown = JSON.parse(body);
    const code = (parsed as { error?: unknown } | null)?.error;
    return typeof code === "string" ? code : undefined;
  } catch {
    return undefined;
  }
};

const withTimeout = (signal?: AbortSignal, timeoutMs?: number) => {
  if (timeoutMs === undefined) return signal;
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
};

interface Call {
  method: "GET" | "POST" | "DELETE";
  path: string;
  body?: unknown;
  sessionId?: string;
  signal?: AbortSignal;
  /** Past this, the request is given up as the API unavailable. */
  timeoutMs?: number;
}

export class ApiClient {
  private readonly base: string;

  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch = fetch,
  ) {
    this.base = baseUrl.replace(/\/+$/, "");
  }

  async identify(
    body: IdentifyRequest,
    signal: AbortSignal,
    timeoutMs: number,
  ): Promise<IdentifyResponse> {
    const res = await this.send({
      method: "POST",
      path: "/workers/session",
      body,
      signal,
      timeoutMs,
    });
    let answer: unknown;
    try {
      answer = await res.json();
    } catch (err) {
      if (signal.aborted || !(err instanceof DOMException && err.name === "TimeoutError"))
        throw err;
      throw new ApiUnavailableError("/workers/session answer timed out", { cause: err });
    }
    return IdentifyResponseSchema.parse(answer);
  }

  async claim(sessionId: string, req: ClaimRequest, signal?: AbortSignal): Promise<ClaimedJob[]> {
    const res = await this.send({
      method: "POST",
      path: `/workers/session/${sessionId}/claim`,
      body: req,
      signal,
    });
    return z.array(ClaimedJobSchema).parse(await res.json());
  }

  async heartbeat(sessionId: string, timeoutMs: number): Promise<HeartbeatResponse> {
    const res = await this.send({
      method: "POST",
      path: `/workers/session/${sessionId}/heartbeat`,
      timeoutMs,
    });
    return HeartbeatResponseSchema.parse(await res.json());
  }

  async complete(sessionId: string, id: string, leaseToken: string, result: unknown) {
    await this.send({
      method: "POST",
      path: `/jobs/${id}/complete`,
      body: { leaseToken, result },
      sessionId,
    });
  }

  async fail(
    sessionId: string,
    id: string,
    leaseToken: string,
    error: string,
    opts: { retryAt?: Date; final?: boolean } = {},
  ): Promise<void> {
    await this.send({
      method: "POST",
      path: `/jobs/${id}/fail`,
      body: {
        leaseToken,
        error,
        retryAt: opts.retryAt?.toISOString(),
        ...(opts.final && { final: true }),
      },
      sessionId,
    });
  }

  async release(sessionId: string, id: string, leaseToken: string, reason: string): Promise<void> {
    await this.send({
      method: "POST",
      path: `/jobs/${id}/release`,
      body: { leaseToken, reason },
      sessionId,
    });
  }

  async report(sessionId: string, report: WorkerReport, signal?: AbortSignal): Promise<void> {
    await this.send({
      method: "POST",
      path: `/workers/session/${sessionId}/report`,
      body: report,
      signal,
    });
  }

  /** The HTTP tools the app defines, and the names of those whose definitions this harness refuses. */
  async httpTools(signal: AbortSignal): Promise<{ tools: HttpTool[]; refused: string[] }> {
    const res = await this.send({ method: "GET", path: "/workers/http-tools", signal });
    const listed = z.object({ tools: z.array(z.unknown()) }).parse(await res.json()).tools;
    const tools: HttpTool[] = [];
    const refused: string[] = [];
    for (const item of listed) {
      const parsed = HttpToolSchema.safeParse(item);
      if (parsed.success) tools.push(parsed.data);
      else refused.push(String((item as { name?: unknown } | null)?.name ?? "an unnamed tool"));
    }
    return { tools, refused };
  }

  async close(sessionId: string, timeoutMs: number): Promise<void> {
    await this.send({
      method: "DELETE",
      path: `/workers/session/${sessionId}`,
      timeoutMs,
    });
  }

  private async send({
    method,
    path,
    body,
    sessionId,
    signal,
    timeoutMs,
  }: Call): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (sessionId !== undefined) headers[SESSION_HEADER] = sessionId;
    let res: Response;
    try {
      res = await this.doFetch(`${this.base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: withTimeout(signal, timeoutMs),
        redirect: "error",
      });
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
    const text = await res.text();
    const code = errorCode(text);
    if (res.status === 410 || code === "unknown_session" || code === "wrong_phase") {
      throw new SessionGoneError(`${path} returned ${res.status} ${code ?? ""}`.trim());
    }
    if (code === "lease_lost") throw new LeaseLostError("lease lost");
    if (res.status === 422 || res.status === 500) {
      throw new ResultRejectedError(`result rejected (${res.status}): ${text}`);
    }
    throw new Error(`${path} returned ${res.status}: ${text}`);
  }
}
