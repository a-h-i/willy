import { useQuery } from "@tanstack/react-query";
import type { WorkerInfo } from "@willy/shared";
import { unwrap } from "../api";
import { useClient } from "../client-context";

export const WORKERS_KEY = ["workers"] as const;

/** Every worker, revoked included; the one query behind System and Settings. */
export function useWorkers(options: { refetchInterval?: number } = {}) {
  const client = useClient();
  return useQuery({
    queryKey: WORKERS_KEY,
    refetchInterval: options.refetchInterval,
    queryFn: async () => unwrap<WorkerInfo[]>(await client.workers.$get()),
  });
}
