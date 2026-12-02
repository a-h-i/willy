import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { Service } from "@willy/shared";
import { type ChangeEvent, lazy, Suspense, useRef, useState } from "react";
import { guarded, issueLine, uniq, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Dialog, DialogClose } from "../../ui/dialog";
import { FormErrors } from "../../ui/field";
import { RowCard } from "../../ui/row-card";
import { ListWell, Section } from "../../ui/section";
import { Switch } from "../../ui/switch";
import { useDeleteFocus } from "../../ui/use-delete-focus";
import { ServiceForm } from "./service-form";

const RulesEditor = lazy(() => import("./rules-editor").then((m) => ({ default: m.RulesEditor })));

interface Panel {
  slug: string;
  kind: "edit" | "rules";
}

/** The services list with its add dialog, import and export, and each row's form and rules editor. */
export function ServicesSection() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [lastKinds, setLastKinds] = useState<Record<string, Panel["kind"]>>({});
  const [importAttempt, setImportAttempt] = useState(0);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{ ok: boolean; lines: string[] } | null>(null);
  const picker = useRef<HTMLInputElement>(null);

  const services = useQuery({
    queryKey: ["services"],
    queryFn: async () => unwrap<Service[]>(await client.services.$get()),
  });
  const openPanel = (next: Panel | null) => {
    setPanel(next);
    if (next) setLastKinds((cur) => ({ ...cur, [next.slug]: next.kind }));
  };
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["services"] });
  const { wrapper, deleted } = useDeleteFocus(services.data?.map((s) => ({ id: s.slug })));
  const deleting = services.data?.find((s) => s.slug === confirming);

  const toggle = (s: Service, active: boolean) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.services[":slug"].$put({
        param: { slug: s.slug },
        json: { ...s, active },
      });
      if (!res.ok) return setActionError(`Could not update ${s.name}.`);
      await refresh();
    }, setActionError);

  const remove = (s: Service) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.services[":slug"].$delete({ param: { slug: s.slug } });
      setConfirming(null);
      if (!res.ok) return setActionError(`Could not delete ${s.name}.`);
      if (panel?.slug === s.slug) openPanel(null);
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
        if (res.status === 200) {
          const { created, updated } = await res.json();
          setImportResult({
            ok: true,
            lines: [`Imported: ${created} created, ${updated} updated`],
          });
          await refresh();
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
        title="Services and rules"
        action={
          <Dialog
            title="Add service"
            open={adding}
            onOpenChange={setAdding}
            trigger={<Button variant="primary">Add service</Button>}
          >
            <ServiceForm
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
        </div>
        <FormErrors lines={errorLines} attempt={importAttempt} />
        <p role="status" className="m-0 text-caption text-ink-muted empty:hidden">
          {importResult?.ok ? importResult.lines[0] : ""}
        </p>
        <ListWell label="Services">
          {services.data?.map((s) => (
            <RowCard
              key={s.slug}
              name={s.name}
              facts={[
                <code key="slug" className="font-mono">
                  {s.slug}
                </code>,
                `priority ${s.priorityWeight}`,
              ]}
              open={panel?.slug === s.slug}
              openLabel={panel?.kind === "rules" ? "Edit" : "Close"}
              onOpenChange={(open) =>
                openPanel(open || panel?.kind === "rules" ? { slug: s.slug, kind: "edit" } : null)
              }
              actions={
                <>
                  <Switch
                    label="Active"
                    aria-label={`Active ${s.name}`}
                    checked={s.active}
                    onCheckedChange={(active) => toggle(s, active)}
                  />
                  <Button
                    size="sm"
                    aria-label={`Rules ${s.name}`}
                    aria-expanded={panel?.slug === s.slug && panel.kind === "rules"}
                    onClick={() =>
                      openPanel(
                        panel?.slug === s.slug && panel.kind === "rules"
                          ? null
                          : { slug: s.slug, kind: "rules" },
                      )
                    }
                  >
                    Rules
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    aria-label={`Delete ${s.name}`}
                    onClick={() => setConfirming(s.slug)}
                  >
                    Delete
                  </Button>
                </>
              }
            >
              {lastKinds[s.slug] === "rules" ? (
                <Suspense
                  fallback={
                    <p className="m-0 text-caption text-ink-muted">Loading the rules editor…</p>
                  }
                >
                  <RulesEditor service={s} onClose={() => openPanel(null)} />
                </Suspense>
              ) : (
                <ServiceForm
                  aria-label={`Edit ${s.name}`}
                  service={s}
                  submitLabel="Save"
                  cancel={<Button onClick={() => openPanel(null)}>Cancel</Button>}
                  onSaved={async () => {
                    await refresh();
                    openPanel(null);
                  }}
                />
              )}
            </RowCard>
          ))}
        </ListWell>
      </Section>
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
