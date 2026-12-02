import { Backlog } from "../system/backlog";
import { Issues } from "../system/issues";
import { Workers } from "../system/workers";

/** What the pipeline is doing, what went wrong, and who is working. */
export function SystemScreen() {
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">System</h1>
      <Backlog />
      <Issues />
      <Workers />
    </div>
  );
}
