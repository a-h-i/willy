import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";

const AS_OF_HEADER = "X-Willy-As-Of";

const byClient = new WeakMap<QueryClient, Map<string, string>>();

function keep(queryClient: QueryClient, queryKey: QueryKey, asOf: string): void {
  let newest = byClient.get(queryClient);
  if (!newest) {
    newest = new Map();
    byClient.set(queryClient, newest);
  }
  const hash = hashKey(queryKey);
  const stored = newest.get(hash);
  if (stored === undefined || Date.parse(asOf) > Date.parse(stored)) newest.set(hash, asOf);
}

/** Keeps the reply's `X-Willy-As-Of` for `queryKey` when it is newer than the one held (an infinite query keeps its newest page's). */
export function rememberAsOf(
  queryClient: QueryClient,
  queryKey: QueryKey,
  res: { headers: Headers },
): void {
  const asOf = res.headers.get(AS_OF_HEADER);
  if (asOf) keep(queryClient, queryKey, asOf);
}

/** The newest time `queryKey`'s data is known to be read at. */
export function storedAsOf(queryClient: QueryClient, queryKey: QueryKey): string | undefined {
  return byClient.get(queryClient)?.get(hashKey(queryKey));
}

/** Records that `queryKey`'s data is as of `asOf`, when that is newer than the one held. */
export function setAsOf(queryClient: QueryClient, queryKey: QueryKey, asOf: string): void {
  keep(queryClient, queryKey, asOf);
}
