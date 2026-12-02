import { Tabs } from "../ui/tabs";
import { RankingSettings } from "./ranking-settings";
import { ServicesScreen } from "./services";
import { SourcesScreen } from "./sources";

/** Settings: sources, services and rules, ranking and the LLM, each in its own tab. */
export function SettingsScreen() {
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">Settings</h1>
      <Tabs
        label="Settings"
        items={[
          {
            value: "sources",
            label: "Sources",
            content: (
              <div className="legacy">
                <SourcesScreen />
              </div>
            ),
          },
          {
            value: "services",
            label: "Services and rules",
            content: (
              <div className="legacy">
                <ServicesScreen />
              </div>
            ),
          },
          {
            value: "ranking",
            label: "Ranking and LLM",
            content: (
              <div className="legacy">
                <RankingSettings />
              </div>
            ),
          },
        ]}
      />
    </div>
  );
}
