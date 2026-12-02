import { getRouteApi } from "@tanstack/react-router";
import { AccountSection } from "../settings/account";
import { RankingSection } from "../settings/ranking/ranking-section";
import { ServicesSection } from "../settings/services/services-section";
import { SourcesSection } from "../settings/sources/sources-section";
import { TeamSection } from "../settings/team";
import { Section } from "../ui/section";
import { Tabs } from "../ui/tabs";
import { parseSection } from "./settings-sections";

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
            content: <SourcesSection />,
          },
          {
            value: "services",
            label: "Services and rules",
            content: <ServicesSection />,
          },
          {
            value: "ranking",
            label: "Ranking and LLM",
            content: <RankingSection />,
          },
          {
            value: "account",
            label: "Account and team",
            content: (
              <div className="flex flex-col gap-8">
                <AccountSection />
                <TeamSection />
              </div>
            ),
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
