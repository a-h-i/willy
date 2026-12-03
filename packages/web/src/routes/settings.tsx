import { getRouteApi, useBlocker } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useLiveSettings } from "../live/apply";
import { AccountSection } from "../settings/account";
import { IndustriesSection } from "../settings/industries/industries-section";
import { RankingSection } from "../settings/ranking/ranking-section";
import { SourcesSection } from "../settings/sources/sources-section";
import { TeamSection } from "../settings/team";
import { WorkerTokensSection } from "../settings/worker-tokens";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Tabs } from "../ui/tabs";
import { parseSection } from "./settings-sections";

const route = getRouteApi("/settings");

/** Settings: five addressable sections, the chosen one kept in the URL. */
export function SettingsScreen() {
  useLiveSettings();
  const [unsaved, setUnsaved] = useState(false);
  const leaving = useRef(false);
  const blocker = useBlocker({
    shouldBlockFn: () => true,
    disabled: !unsaved,
    enableBeforeUnload: () => unsaved,
    withResolver: true,
  });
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
            content: <SourcesSection onUnsavedChange={setUnsaved} />,
          },
          {
            value: "industries",
            label: "Industries",
            content: <IndustriesSection onUnsavedChange={setUnsaved} />,
          },
          {
            value: "ranking",
            label: "Ranking and LLM",
            content: <RankingSection onUnsavedChange={setUnsaved} />,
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
            content: <WorkerTokensSection />,
          },
        ]}
      />
      <ConfirmDialog
        title="Leave without saving?"
        description="Your unsaved changes will be lost."
        confirmLabel="Leave"
        cancelLabel="Stay"
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && !leaving.current) blocker.reset?.();
          leaving.current = false;
        }}
        onConfirm={() => {
          leaving.current = true;
          blocker.proceed?.();
        }}
      />
    </div>
  );
}
