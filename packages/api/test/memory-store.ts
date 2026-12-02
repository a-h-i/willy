import { type ObjectStore, StoreTimeoutError, StoreUnavailableError } from "../src/storage/store";

export type MemoryStore = ObjectStore & {
  /** Stores an object of `size` bytes, as an upload through a presigned URL would. */
  put(key: string, size: number): void;
  keys(): string[];
  /** How many times `stat` was called. */
  stats: number;
  /** When set, `stat` and `delete` reject with `StoreUnavailableError`. */
  failing: boolean;
  /** When set, `stat` and `delete` never settle. */
  hanging: boolean;
  /** Keys whose `delete` rejects with `StoreUnavailableError`. */
  undeletable: Set<string>;
};

/** An in-memory `ObjectStore` whose presigned URLs read `memory://<method>/<key>?<opts>`. */
export function memoryStore(): MemoryStore {
  const objects = new Map<string, number>();
  const url = (method: string, key: string, opts: Record<string, string | number>) => {
    const query = new URLSearchParams(
      Object.entries(opts).map(([k, v]): [string, string] => [k, String(v)]),
    );
    return `memory://${method}/${key}?${query}`;
  };
  const reachable = (): Promise<void> => {
    if (store.hanging) return new Promise(() => {});
    if (store.failing) return Promise.reject(new StoreUnavailableError("memory store failing"));
    return Promise.resolve();
  };
  const store: MemoryStore = {
    stats: 0,
    failing: false,
    hanging: false,
    undeletable: new Set(),
    put: (key, size) => {
      objects.set(key, size);
    },
    keys: () => [...objects.keys()],
    presignPut: (key, expiresInSeconds) => url("PUT", key, { expiresInSeconds }),
    presignGet: (key, opts) => url("GET", key, opts),
    async stat(key) {
      store.stats++;
      await reachable();
      const size = objects.get(key);
      return size === undefined ? null : { size };
    },
    async delete(key) {
      await reachable();
      if (store.undeletable.has(key)) throw new StoreUnavailableError("memory store refused");
      objects.delete(key);
    },
  };
  return store;
}

/** A store whose `stat` and `delete` give up after `ms` with `StoreTimeoutError`, as `s3Store` does. */
export function timed(inner: ObjectStore, ms: number): ObjectStore {
  const bounded = <T>(work: Promise<T>) =>
    Promise.race([
      work,
      Bun.sleep(ms).then(() => {
        throw new StoreTimeoutError("timed out");
      }),
    ]);
  return {
    ...inner,
    stat: (key) => bounded(inner.stat(key)),
    delete: (key) => bounded(inner.delete(key)),
  };
}
