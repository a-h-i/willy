/** How long a network call to the object store may take. */
export const STORE_TIMEOUT_MS = 5_000;

/** A private bucket reached only through presigned URLs, plus the two calls the API makes itself. */
export interface ObjectStore {
  presignPut(key: string, expiresInSeconds: number): string;
  presignGet(
    key: string,
    opts: { expiresInSeconds: number; contentType: string; disposition: string },
  ): string;
  /** The stored object's size, or null when there is none. */
  stat(key: string): Promise<{ size: number } | null>;
  /** Removes the object; removing a missing one succeeds. */
  delete(key: string): Promise<void>;
}

export interface StorageConfig {
  /** Endpoint presigned URLs name, which browsers reach. */
  endpoint: string;
  /** Endpoint the API calls itself. */
  internalEndpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  virtualHosted: boolean;
}

/** The object store failed or did not answer in time. */
export class StoreUnavailableError extends Error {
  override name = "StoreUnavailableError";
}

/** The object store did not answer in time. */
export class StoreTimeoutError extends StoreUnavailableError {
  override name = "StoreTimeoutError";
}
