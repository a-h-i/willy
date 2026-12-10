import { Hammer } from "lucide-react";
import { Card } from "./card";
import { EmptyState } from "./empty-state";

/** The place of a panel whose data is being rebuilt. */
export function BeingRebuilt({ hint }: { hint: string }) {
  return (
    <Card>
      <EmptyState icon={Hammer} title="Being rebuilt" hint={hint} />
    </Card>
  );
}
