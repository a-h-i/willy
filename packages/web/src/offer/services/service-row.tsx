import type { ServiceView } from "@willy/shared";
import { lazy, Suspense, useEffect, useId, useState } from "react";
import { BookmarkTabs } from "../../ui/bookmark-tabs";
import { Switch } from "../../ui/switch";
import { lastChangeLine } from "./changed-since";
import { type DetailsDraft, DetailsTab } from "./details-tab";
import { type RulesDraft, rulesDirty } from "./rule-fields";
import { toFormState } from "./service-form";

const RulesEditor = lazy(() => import("./rules-editor").then((m) => ({ default: m.RulesEditor })));

const CHIP = "inline-flex h-6 items-center rounded-pill bg-sunken px-3 text-caption text-ink-muted";

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One service: a header row with its Active switch that expands into the Details and Rules tabs; unsaved edits survive tab switches and collapsing. */
export function ServiceRow({
  service,
  open,
  onOpenChange,
  onToggleActive,
  onDelete,
  onDuplicate,
  onSaved,
  onUnsavedChange,
}: {
  service: ServiceView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggleActive: (active: boolean) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const nameId = useId();
  const metaId = useId();
  const [tab, setTab] = useState("details");
  const [details, setDetails] = useState<DetailsDraft | null>(null);
  const [rules, setRules] = useState<RulesDraft | null>(null);
  const unsaved =
    (details !== null &&
      JSON.stringify({ ...details.fields, active: service.active }) !==
        JSON.stringify(toFormState(service))) ||
    rulesDirty(service, rules);

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  const header = (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 p-4">
      <button
        type="button"
        data-row-toggle=""
        aria-expanded={open}
        aria-labelledby={nameId}
        aria-describedby={metaId}
        onClick={() => onOpenChange(!open)}
        className="flex min-w-0 flex-1 basis-60 cursor-pointer items-center gap-3 border-0 bg-transparent p-0 text-left text-ink"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span id={nameId} className="min-w-0 break-words text-heading">
            {service.name}
          </span>
          <span
            id={metaId}
            className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-ink-muted"
          >
            <code className="font-mono">{service.slug}</code>
            {!service.activatedAt && <span className={CHIP}>Unactivated service</span>}
            <span>priority {service.priorityWeight}</span>
            <span className={CHIP}>{plural(service.rules.length, "rule")}</span>
            <span className={CHIP}>LLM at {service.llmThreshold}</span>
            <span>{lastChangeLine(service)}</span>
            {service.profiles.length > 0 && (
              <span>For {service.profiles.map((p) => p.name).join(", ")}</span>
            )}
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
      <Switch
        label="Active"
        aria-label={`Active ${service.name}`}
        checked={service.active}
        onCheckedChange={onToggleActive}
      />
    </div>
  );

  return (
    <li className="list-none">
      <BookmarkTabs
        label={service.name}
        header={header}
        open={open}
        value={tab}
        onValueChange={setTab}
        items={[
          {
            value: "details",
            label: "Details",
            content: (
              <DetailsTab
                service={service}
                draft={details}
                setDraft={setDetails}
                onSaved={onSaved}
                onDelete={onDelete}
                onToggleActive={onToggleActive}
                onDuplicate={onDuplicate}
              />
            ),
          },
          {
            value: "rules",
            label: `Rules · ${service.rules.length}`,
            content: (
              <Suspense
                fallback={<p className="m-0 p-6 text-caption text-ink-muted">Loading the rules…</p>}
              >
                <RulesEditor
                  service={service}
                  draft={rules}
                  setDraft={setRules}
                  onDelete={onDelete}
                  onToggleActive={onToggleActive}
                />
              </Suspense>
            ),
          },
        ]}
      />
    </li>
  );
}
