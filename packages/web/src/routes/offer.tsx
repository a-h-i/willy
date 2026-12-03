import { useBlocker } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { useLiveSettings } from "../live/apply";
import { ProfilesSection } from "../offer/profiles/profiles-section";
import { ServicesSection } from "../offer/services/services-section";
import { WhoWeAre } from "../offer/who-we-are";
import { ConfirmDialog } from "../ui/confirm-dialog";

/** What you sell and to whom: who we are, the services and their rules, and the customer profiles. */
export function OfferScreen() {
  useLiveSettings();
  const [unsavedWho, setUnsavedWho] = useState(false);
  const [unsavedServices, setUnsavedServices] = useState(false);
  const [unsavedProfiles, setUnsavedProfiles] = useState(false);
  const unsaved = unsavedWho || unsavedServices || unsavedProfiles;
  const leaving = useRef(false);
  const blocker = useBlocker({
    shouldBlockFn: () => true,
    disabled: !unsaved,
    enableBeforeUnload: () => unsaved,
    withResolver: true,
  });
  return (
    <div className="flex flex-col gap-8">
      <h1 className="m-0 text-display">Offer</h1>
      <WhoWeAre onUnsavedChange={setUnsavedWho} />
      <ServicesSection onUnsavedChange={setUnsavedServices} />
      <ProfilesSection onUnsavedChange={setUnsavedProfiles} />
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
