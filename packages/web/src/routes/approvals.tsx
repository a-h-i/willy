import { useSearch } from "@tanstack/react-router";
import { ApprovalList } from "../approvals/approval-list";
import { parseApprovalsSearch } from "../approvals/search";

/** The pipeline approvals waiting for a person's decision. */
export function ApprovalsScreen() {
  const search = useSearch({ strict: false, select: parseApprovalsSearch });
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">Approvals</h1>
      <ApprovalList search={search} />
    </div>
  );
}
