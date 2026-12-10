import {
  type RobotsEntry,
  RobotsLookupResponseSchema,
  type RobotsStoreRequest,
} from "@willy/shared";
import type { RobotsStore } from "./robots";

/** The API's shared robots.txt store, over plain fetch with the worker token. */
export class RobotsClient implements RobotsStore {
  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly doFetch: typeof fetch = fetch,
  ) {}

  async lookupRobots(origin: string, signal?: AbortSignal): Promise<RobotsEntry | null> {
    const url = `${this.baseUrl}/workers/robots?${new URLSearchParams({ origin })}`;
    const res = await this.send(url, { signal });
    return RobotsLookupResponseSchema.parse(await res.json()).robots;
  }

  async storeRobots(req: RobotsStoreRequest, signal?: AbortSignal): Promise<void> {
    await this.send(`${this.baseUrl}/workers/robots`, {
      method: "POST",
      body: JSON.stringify(req),
      headers: { "content-type": "application/json" },
      signal,
    });
  }

  private async send(url: string, init: RequestInit): Promise<Response> {
    const res = await this.doFetch(url, {
      ...init,
      redirect: "error",
      headers: { ...init.headers, authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) throw new Error(`robots store answered ${res.status}`);
    return res;
  }
}
