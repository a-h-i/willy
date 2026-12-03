import { useBlocker } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { ServicesSection } from "../offer/services/services-section";
import { ConfirmDialog } from "../ui/confirm-dialog";

/** What you sell and to whom: the services and their rules. */
export function OfferScreen() {
  const [unsaved, setUnsaved] = useState(false);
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
      <ServicesSection onUnsavedChange={setUnsaved} />
      <ConfirmDialog
        title="Leave without saving?"
        description="Your unsaved changes to a service will be lost."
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
