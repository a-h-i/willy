import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ServiceView } from "@willy/shared";
import { type ChangeEvent, useRef, useState } from "react";
import { frozenLine, guarded, issueLine, uniq, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Dialog, DialogClose } from "../../ui/dialog";
import { FormErrors } from "../../ui/field";
import { ListWell, Section } from "../../ui/section";
import { Switch } from "../../ui/switch";
import { useDeleteFocus } from "../../ui/use-delete-focus";
import { ServiceForm } from "./service-form";
import { ServiceRow } from "./service-row";

const SHOW_INACTIVE_KEY = "willy.services.showInactive";

function readShowInactive() {
  try {
    return localStorage.getItem(SHOW_INACTIVE_KEY) === "true";
  } catch {
    return false;
  }
}

function storeShowInactive(show: boolean) {
  try {
    localStorage.setItem(SHOW_INACTIVE_KEY, String(show));
  } catch {
    // the choice then lasts only this visit
  }
}

/** The services list with its add dialog, import and export, and each row's form and rules editor. */
export function ServicesSection({
  onUnsavedChange,
}: {
  onUnsavedChange?: (unsaved: boolean) => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [expanded, setExpanded] = useState<string | null>(null);
  const unsavedSlugs = useRef(new Set<string>());
  const markUnsaved = (slug: string, unsaved: boolean) => {
    if (unsaved) unsavedSlugs.current.add(slug);
    else unsavedSlugs.current.delete(slug);
    onUnsavedChange?.(unsavedSlugs.current.size > 0);
  };
  const [importAttempt, setImportAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  const [duplicating, setDuplicating] = useState<ServiceView | null>(null);
  const [showInactive, setShowInactive] = useState(readShowInactive);
  const [activating, setActivating] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{ ok: boolean; lines: string[] } | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const services = useQuery({
    queryKey: ["services"],
    queryFn: async () => unwrap<ServiceView[]>(await client.services.$get()),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["services"] });
  const visible = services.data?.filter(
    (s) => s.activatedAt === null || s.active || showInactive || s.slug === expanded,
  );
  const { wrapper, deleted } = useDeleteFocus(visible?.map((s) => ({ id: s.slug })));
  const deleting = services.data?.find((s) => s.slug === confirming);
  const activatingService = services.data?.find((s) => s.slug === activating);

  const toggle = (s: ServiceView, active: boolean) =>
    guarded(async () => {
      setActionError(null);
      if (active && s.activatedAt === null) return setActivating(s.slug);
      const res = await client.services[":slug"].$patch({
        param: { slug: s.slug },
        json: { active },
      });
      if (!res.ok) return setActionError(`Could not update ${s.name}.`);
      await refresh();
    }, setActionError);

  const activate = (s: ServiceView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.services[":slug"].$patch({
        param: { slug: s.slug },
        json: { active: true },
      });
      if (!res.ok) return setActionError(`Could not update ${s.name}.`);
      await refresh();
    }, setActionError);

  const remove = (s: ServiceView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.services[":slug"].$delete({ param: { slug: s.slug } });
      setConfirming(null);
      if (!res.ok) return setActionError(`Could not delete ${s.name}.`);
      if (expanded === s.slug) setExpanded(null);
      deleted(s.slug);
      await refresh();
    }, setActionError);

  const exportBundle = () =>
    guarded(async () => {
      setActionError(null);
      const res = await client.services.export.$get();
      if (!res.ok) return setActionError("Could not export the services.");
      const url = URL.createObjectURL(new Blob([JSON.stringify(await res.json(), null, 2)]));
      const link = document.createElement("a");
      link.href = url;
      link.download = "willy-services.json";
      link.click();
      URL.revokeObjectURL(url);
    }, setActionError);

  async function importBundle(e: ChangeEvent<HTMLInputElement>) {
    setImportAttempt((n) => n + 1);
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    let json: Parameters<typeof client.services.import.$post>[0]["json"];
    try {
      json = JSON.parse(await file.text());
    } catch {
      return setImportResult({ ok: false, lines: ["The file is not valid JSON."] });
    }
    await guarded(
      async () => {
        const res = await client.services.import.$post({ json });
        const frozen = res.status === 409 ? await frozenLine(res) : null;
        if (res.status === 200) {
          const { created, updated } = await res.json();
          setImportResult({
            ok: true,
            lines: [`Imported: ${created} created, ${updated} updated`],
          });
          await refresh();
        } else if (frozen) {
          setImportResult({ ok: false, lines: [frozen] });
        } else if (res.status === 400) {
          const { issues } = await res.json();
          setImportResult({ ok: false, lines: uniq(issues.map(issueLine)) });
        } else {
          setImportResult({ ok: false, lines: ["Import failed."] });
        }
      },
      (msg) => setImportResult({ ok: false, lines: [msg] }),
    );
  }

  const errorLines = [
    ...(actionError ? [actionError] : []),
    ...(services.isError ? ["Could not load services."] : []),
    ...(importResult && !importResult.ok ? importResult.lines : []),
  ];

  return (
    <div ref={wrapper} className="flex flex-col gap-8">
      <Section
        title="Services"
        action={
          <Dialog
            title="Add service"
            open={adding || duplicating !== null}
            onOpenChange={(open) => {
              setAdding(open);
              if (!open) setDuplicating(null);
            }}
            trigger={<Button>Add service</Button>}
          >
            <ServiceForm
              key={duplicating?.slug ?? ""}
              copyOf={duplicating ?? undefined}
              aria-label="Add service"
              submitLabel="Add service"
              primary
              cancel={
                <DialogClose asChild>
                  <Button>Cancel</Button>
                </DialogClose>
              }
              onSaved={async () => {
                await refresh();
                setAdding(false);
                setDuplicating(null);
              }}
            />
          </Dialog>
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={() => picker.current?.click()}>Import</Button>
          <input
            ref={picker}
            type="file"
            accept="application/json,.json"
            aria-label="Import bundle"
            hidden
            onChange={importBundle}
          />
          <Button onClick={exportBundle}>Export</Button>
          <Switch
            label="Show inactive"
            checked={showInactive}
            onCheckedChange={(show) => {
              setShowInactive(show);
              storeShowInactive(show);
            }}
          />
        </div>
        <FormErrors lines={errorLines} attempt={importAttempt} />
        <p role="status" className="m-0 text-caption text-ink-muted empty:hidden">
          {importResult?.ok ? importResult.lines[0] : ""}
        </p>
        <ListWell label="Services">
          {visible?.map((s) => (
            <ServiceRow
              key={s.slug}
              service={s}
              open={expanded === s.slug}
              onOpenChange={(open) => setExpanded(open ? s.slug : null)}
              onToggleActive={(active) => toggle(s, active)}
              onDelete={() => setConfirming(s.slug)}
              onDuplicate={() => setDuplicating(s)}
              onSaved={refresh}
              onUnsavedChange={(unsaved) => markUnsaved(s.slug, unsaved)}
            />
          ))}
        </ListWell>
      </Section>
      {activatingService && (
        <ConfirmDialog
          title="Activate this service?"
          description="Its name, pitch, target signals and disqualifiers can no longer be changed, and it can no longer be deleted. Leads that pass its rules get a fit."
          confirmLabel="Activate"
          open
          onOpenChange={(open) => {
            if (!open) setActivating(null);
          }}
          onConfirm={() => activate(activatingService)}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete ${deleting.name}?`}
          description="Its rules and fits go with it."
          confirmLabel="Delete service"
          danger
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
          onConfirm={() => remove(deleting)}
        />
      )}
    </div>
  );
}
