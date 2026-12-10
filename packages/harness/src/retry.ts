/** A job failed for a cause that cannot change before `retryAt`, so its retry should wait until then. */
export class RetryLater extends Error {
  constructor(
    message: string,
    readonly retryAt?: Date,
  ) {
    super(message);
    this.name = "RetryLater";
  }
}

/** A job failed for a cause another attempt would not change, so it ends without a retry. */
export class FinalFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FinalFailure";
  }
}
