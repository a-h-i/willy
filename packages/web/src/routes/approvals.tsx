import { ApprovalList } from "../approvals/approval-list";

/** The pipeline approvals waiting for a person's decision. */
export function ApprovalsScreen() {
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">Approvals</h1>
      <ApprovalList />
    </div>
  );
}
