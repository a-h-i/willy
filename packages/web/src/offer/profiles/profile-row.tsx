import type { CustomerProfileView } from "@willy/shared";
import { useEffect, useId, useState } from "react";
import { ROLE_LABELS } from "../../format";
import { ServicePill } from "../../ui/service-pill";
import { lastChangeLine } from "../services/changed-since";
import { ProfileForm } from "./profile-form";

const CHIP = "inline-flex h-6 items-center rounded-pill bg-sunken px-3 text-caption text-ink-muted";
const MAX_LISTED_REGIONS = 3;

/** "10–200 people", "from 10 people", "up to 200 people", or nothing when neither is set. */
function sizeLine({ sizeMin, sizeMax }: CustomerProfileView): string | null {
  if (sizeMin !== null && sizeMax !== null) return `${sizeMin}–${sizeMax} people`;
  if (sizeMin !== null) return `from ${sizeMin} people`;
  if (sizeMax !== null) return `up to ${sizeMax} people`;
  return null;
}

/** The codes when there are few, else a count. */
function regionsLine({ regions }: CustomerProfileView): string | null {
  if (regions.length === 0) return null;
  if (regions.length <= MAX_LISTED_REGIONS) return regions.join(", ");
  return `${regions.length} countries`;
}

function facts(p: CustomerProfileView): string[] {
  return [
    sizeLine(p),
    regionsLine(p),
    p.roleKinds.length > 0 ? p.roleKinds.map((r) => ROLE_LABELS[r]).join(", ") : null,
    lastChangeLine(p),
  ].filter((f): f is string => f !== null);
}

/** One customer profile: a header with its services and facts that expands into its whole form; unsaved edits survive collapsing. */
export function ProfileRow({
  profile,
  open,
  onOpenChange,
  onDelete,
  onSaved,
  onUnsavedChange,
}: {
  profile: CustomerProfileView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDelete: () => void;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const nameId = useId();
  const metaId = useId();
  const [unsaved, setUnsaved] = useState(false);
  const panelId = useId();
  const [opened, setOpened] = useState(open);
  if (open && !opened) setOpened(true);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  return (
    <li className="list-none rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised shadow-raised [--field-radius:max(4px,calc(var(--radius-lg)-var(--space-3)-var(--space-4)))]">
      <button
        type="button"
        data-row-toggle=""
        aria-expanded={open}
        aria-controls={opened ? panelId : undefined}
        aria-labelledby={nameId}
        aria-describedby={metaId}
        onClick={() => onOpenChange(!open)}
        className="flex w-full min-w-0 cursor-pointer items-center gap-3 border-0 bg-transparent p-4 text-left text-ink"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex flex-wrap items-center gap-2">
            <span id={nameId} className="min-w-0 break-words text-heading">
              {profile.name}
            </span>
            {profile.services.map((s) => (
              <ServicePill key={s.slug} name={s.name} />
            ))}
          </span>
          <span
            id={metaId}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-ink-muted"
          >
            {facts(profile).map((fact) => (
              <span key={fact} className="min-w-0 break-words">
                {fact}
              </span>
            ))}
            {unsaved && <span className={CHIP}>Unsaved changes</span>}
          </span>
        </span>
        <svg
          viewBox="0 0 24 24"
          aria-hidden="true"
          className={`size-5 shrink-0 fill-none stroke-current stroke-2 text-ink-muted ${open ? "rotate-180" : ""}`}
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {opened && (
        <div id={panelId} hidden={!open} className="border-t border-line p-6">
          <ProfileForm
            profile={profile}
            submitLabel="Save"
            onDelete={onDelete}
            onSaved={onSaved}
            onUnsavedChange={setUnsaved}
          />
        </div>
      )}
    </li>
  );
}
