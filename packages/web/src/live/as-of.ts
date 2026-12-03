import { hashKey, type QueryKey } from "@tanstack/react-query";

const AS_OF_HEADER = "X-Willy-As-Of";

const newest = new Map<string, string>();

function keep(queryKey: QueryKey, asOf: string): void {
  const hash = hashKey(queryKey);
  const stored = newest.get(hash);
  if (stored === undefined || Date.parse(asOf) > Date.parse(stored)) newest.set(hash, asOf);
}

/** Keeps the reply's `X-Willy-As-Of` for `queryKey` when it is newer than the one held (an infinite query keeps its newest page's). */
export function rememberAsOf(queryKey: QueryKey, res: { headers: Headers }): void {
  const asOf = res.headers.get(AS_OF_HEADER);
  if (asOf) keep(queryKey, asOf);
}

/** The newest time `queryKey`'s data is known to be read at. */
export function storedAsOf(queryKey: QueryKey): string | undefined {
  return newest.get(hashKey(queryKey));
}

/** Records that `queryKey`'s data is as of `asOf`, when that is newer than the one held. */
export function setAsOf(queryKey: QueryKey, asOf: string): void {
  keep(queryKey, asOf);
}
