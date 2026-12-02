import type { Capability } from "@willy/shared";

/** A provider's quota is used up or its key was rejected; the message names only the capability. */
export class QuotaExhausted extends Error {
  constructor(
    readonly capability: Capability,
    readonly opts: { retryAfter?: Date; rejectedKey?: boolean; reason?: string } = {},
  ) {
    super(
      `${capability} ${opts.rejectedKey ? "key rejected" : "quota exhausted"}${opts.reason ? `: ${opts.reason}` : ""}`,
    );
    this.name = "QuotaExhausted";
  }
}
