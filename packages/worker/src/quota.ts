import type { Capability } from "@willy/shared";

/** A provider's quota is used up or its key was rejected; the message names only the capability. */
export class QuotaExhausted extends Error {
  constructor(
    readonly capability: Capability,
    readonly opts: {
      retryAfter?: Date;
      rejectedKey?: boolean;
      reason?: string;
      quiet?: boolean;
    } = {},
  ) {
    super(
      `${capability} ${opts.rejectedKey ? "key rejected" : "quota exhausted"}${opts.reason ? `: ${opts.reason}` : ""}`,
    );
    this.name = "QuotaExhausted";
  }
}

/** A capability this worker offers cannot run for now, such as a model that failed to download or load. */
export class CapabilityUnavailable extends Error {
  constructor(
    readonly capability: Capability,
    readonly reason: string,
  ) {
    super(`${capability} unavailable: ${reason}`);
    this.name = "CapabilityUnavailable";
  }
}
