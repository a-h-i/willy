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
