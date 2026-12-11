import { useQuery } from "@tanstack/react-query";
import { LIVE } from "@willy/shared";
import type { Approvals } from "@willy/shared/engine";
import { unwrap } from "../api";
import { useClient } from "../client-context";
import { useLiveApply } from "../live/apply";
import type { ApprovalsSearch } from "./search";

/** The oldest pending approvals, of one run or node of it when asked, and how many are pending. */
export function useApprovals({ run, node }: ApprovalsSearch = {}) {
  const client = useClient();
  useLiveApply([LIVE.pipelines]);
  return useQuery({
    queryKey: ["pipelines", "approvals", run ?? null, node ?? null],
    queryFn: async () =>
      unwrap<Approvals>(
        await client.approvals.$get({
          query: { ...(run && { runId: run }), ...(node && { nodeId: node }) },
        }),
      ),
  });
}
