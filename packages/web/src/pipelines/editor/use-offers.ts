import { useQuery } from "@tanstack/react-query";
import type { OfferedCapability } from "@willy/shared";
import { LIVE } from "@willy/shared";
import { unwrap } from "../../api";
import { useClient } from "../../client-context";
import { useLiveApply } from "../../live/apply";

/** Every tool and model a worker has offered, live or not. */
export function useOffers() {
  const client = useClient();
  useLiveApply([LIVE.workers]);
  return useQuery({
    queryKey: ["workers", "capabilities"],
    queryFn: async () => unwrap<OfferedCapability[]>(await client.workers.capabilities.$get()),
  });
}
