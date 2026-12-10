import { Issues } from "../system/issues";
import { Workers } from "../system/workers";
import { BeingRebuilt } from "../ui/being-rebuilt";
import { Section } from "../ui/section";

/** What the pipeline is doing, what went wrong, and who is working. */
export function SystemScreen() {
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">System</h1>
      <Section title="Queue">
        <BeingRebuilt hint="The pipeline queue returns with the new engine." />
      </Section>
      <Issues />
      <Workers />
    </div>
  );
}
