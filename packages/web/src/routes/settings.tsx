import { getRouteApi } from "@tanstack/react-router";
import { Section } from "../ui/section";
import { Tabs } from "../ui/tabs";
import { RankingSettings } from "./ranking-settings";
import { ServicesScreen } from "./services";
import { parseSection } from "./settings-sections";
import { SourcesScreen } from "./sources";

const route = getRouteApi("/settings");

/** Settings: five addressable sections, the chosen one kept in the URL. */
export function SettingsScreen() {
  const section = route.useSearch({
    select: (search) => search.section ?? "sources",
  });
  const navigate = route.useNavigate();
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">Settings</h1>
      <Tabs
        label="Settings"
        value={section}
        onValueChange={(next) => {
          const chosen = parseSection(next);
          if (chosen) void navigate({ search: { section: chosen } });
        }}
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
          {
            value: "account",
            label: "Account and team",
            content: <Section title="Account and team" caption="Nothing to set here yet." />,
          },
          {
            value: "workers",
            label: "Worker tokens",
            content: <Section title="Worker tokens" caption="Nothing to set here yet." />,
          },
        ]}
      />
    </div>
  );
}
