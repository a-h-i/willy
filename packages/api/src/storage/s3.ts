import {
  type ObjectStore,
  STORE_TIMEOUT_MS,
  type StorageConfig,
  StoreTimeoutError,
  StoreUnavailableError,
} from "./store";

/** An `ObjectStore` over an S3-compatible bucket; `stat` and `delete` give up after `timeoutMs`. */
export function s3Store(config: StorageConfig, opts: { timeoutMs?: number } = {}): ObjectStore {
  const timeoutMs = opts.timeoutMs ?? STORE_TIMEOUT_MS;
  const client = new Bun.S3Client({
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    virtualHostedStyle: config.virtualHosted,
  });

  /** Settles with `work`, or rejects with `StoreUnavailableError` when it fails and `StoreTimeoutError` when it outlasts the timeout. */
  async function bounded<T>(call: string, work: Promise<T>): Promise<T> {
    let timer: Timer | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new StoreTimeoutError(`object store ${call} timed out`)),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([work, timeout]);
    } catch (err) {
      if (err instanceof StoreUnavailableError) throw err;
      throw new StoreUnavailableError(`object store ${call} failed`, { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    presignPut: (key, expiresInSeconds) =>
      client.presign(key, { method: "PUT", expiresIn: expiresInSeconds }),
    presignGet: (key, { expiresInSeconds, contentType, disposition }) =>
      client.presign(key, {
        method: "GET",
        expiresIn: expiresInSeconds,
        type: contentType,
        contentDisposition: disposition,
      }),
    async stat(key) {
      const found = client.stat(key).then(
        (s) => ({ size: s.size }),
        (err: unknown) => {
          if ((err as { code?: unknown } | null)?.code === "NoSuchKey") return null;
          throw err;
        },
      );
      return bounded("stat", found);
    },
    delete: (key) => bounded("delete", client.delete(key)),
  };
}
