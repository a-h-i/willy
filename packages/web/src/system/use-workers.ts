import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LIVE, type WorkerInfo } from "@willy/shared";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { useLiveApply } from "../live/apply";
import { rememberAsOf } from "../live/as-of";

export const WORKERS_KEY = ["workers"] as const;

/** Every worker, revoked included, kept current by `willy.workers`; the one query behind System and Settings. */
export function useWorkers() {
  const client = useClient();
  const queryClient = useQueryClient();
  useLiveApply([LIVE.workers]);
  return useQuery({
    queryKey: WORKERS_KEY,
    queryFn: async () => {
      const res = await client.workers.$get();
      rememberAsOf(queryClient, WORKERS_KEY, res);
      return unwrap<WorkerInfo[]>(res);
    },
  });
}
