import { type Capability, type ClaimedJob, ClaimedJobSchema } from "@willy/shared";
import { z } from "zod";

export class UnauthorizedError extends Error {}
export class LeaseLostError extends Error {}
export class ApiUnavailableError extends Error {}
export class ResultRejectedError extends Error {}

export class ApiClient {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch = fetch,
  ) {}

  async claim(
    capabilities: Capability[],
    max: number,
    waitSeconds: number,
    signal?: AbortSignal,
  ): Promise<ClaimedJob[]> {
    const res = await this.post("/jobs/claim", { capabilities, max, waitSeconds }, signal);
    return z.array(ClaimedJobSchema).parse(await res.json());
  }

  async heartbeat(id: string, leaseToken: string): Promise<void> {
    await this.post(`/jobs/${id}/heartbeat`, { leaseToken });
  }

  async result(id: string, leaseToken: string, result: unknown): Promise<void> {
    await this.post(`/jobs/${id}/result`, { leaseToken, result });
  }

  async fail(id: string, leaseToken: string, error: string): Promise<void> {
    await this.post(`/jobs/${id}/fail`, { leaseToken, error });
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    let res: Response;
    try {
      res = await this.doFetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      throw new ApiUnavailableError(`request to ${path} failed`, { cause: err });
    }
    if (res.ok) return res;
    if (res.status === 401) throw new UnauthorizedError("worker token rejected");
    if (res.status === 409) throw new LeaseLostError("lease lost");
    if (res.status === 422 || (res.status === 500 && path.endsWith("/result"))) {
      throw new ResultRejectedError(`result rejected (${res.status}): ${await res.text()}`);
    }
    if (res.status >= 500) throw new ApiUnavailableError(`${path} returned ${res.status}`);
    throw new Error(`${path} returned ${res.status}: ${await res.text()}`);
  }
}
