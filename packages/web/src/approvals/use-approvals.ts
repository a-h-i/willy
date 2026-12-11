import { useQuery } from "@tanstack/react-query";
import { LIVE } from "@willy/shared";
import type { Approvals } from "@willy/shared/engine";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { useLiveApply } from "../live/apply";

/** The oldest pending approvals and how many are pending. */
export function useApprovals() {
  const client = useClient();
  useLiveApply([LIVE.pipelines]);
  return useQuery({
    queryKey: ["pipelines", "approvals"],
    queryFn: async () => unwrap<Approvals>(await client.approvals.$get()),
  });
}
