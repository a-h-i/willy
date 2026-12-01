import type { LeadStatus } from "@willy/shared";

export class LeadNotFoundError extends Error {}
export class DoNotContactPermanentError extends Error {}
export class NoChangeError extends Error {}
export class UnknownServiceError extends Error {}

/** A move whose expected state no longer matches the lead's; `current` is the lead's state. */
export class StatusConflictError extends Error {
  constructor(readonly current: LeadStatus) {
    super(`lead is ${current}`);
  }
}
