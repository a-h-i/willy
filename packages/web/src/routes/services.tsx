import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type Service, ServiceSchema } from "@willy/shared";
import { type ChangeEvent, lazy, type SubmitEvent, Suspense, useState } from "react";
import { guarded, issueLine, uniq, unwrap } from "../api";
import { useClient } from "../client-context";

const RulesEditor = lazy(() => import("./rules-editor").then((m) => ({ default: m.RulesEditor })));

interface FormState {
  slug: string;
  name: string;
  pitch: string;
  priceNotes: string;
  targetSignals: string;
  disqualifiers: string;
  priorityWeight: string;
  active: boolean;
  rules: Service["rules"];
  llmThreshold: number;
}

interface Editing {
  original: string | null;
  state: FormState;
}

const EMPTY: FormState = {
  slug: "",
  name: "",
  pitch: "",
  priceNotes: "",
  targetSignals: "",
  disqualifiers: "",
  priorityWeight: "0.5",
  active: true,
  rules: [],
  llmThreshold: 25,
};

const toLines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

function toFormState(s: Service): FormState {
  return {
    ...s,
    targetSignals: s.targetSignals.join("\n"),
    disqualifiers: s.disqualifiers.join("\n"),
    priorityWeight: String(s.priorityWeight),
  };
}

function toCandidate(f: FormState) {
  return {
    ...f,
    targetSignals: toLines(f.targetSignals),
    disqualifiers: toLines(f.disqualifiers),
    priorityWeight: f.priorityWeight.trim() === "" ? Number.NaN : Number(f.priorityWeight),
  };
}

export function ServicesScreen() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [ruling, setRuling] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<{ ok: boolean; lines: string[] } | null>(null);

  const services = useQuery({
    queryKey: ["services"],
    queryFn: async () => unwrap<Service[]>(await client.services.$get()),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["services"] });
  const rulingService = services.data?.find((s) => s.slug === ruling);

  function edit(original: string | null, state: FormState) {
    setErrors([]);
    setRuling(null);
    setEditing({ original, state });
  }

  async function save(e: SubmitEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editing) return;
    const latest = services.data?.find((s) => s.slug === editing.original);
    const parsed = ServiceSchema.safeParse({
      ...toCandidate(editing.state),
      ...(latest && { rules: latest.rules, llmThreshold: latest.llmThreshold }),
    });
    if (!parsed.success) return setErrors(uniq(parsed.error.issues.map(issueLine)));
    const { original } = editing;
    const res = original
      ? await client.services[":slug"].$put({ param: { slug: original }, json: parsed.data })
      : await client.services.$post({ json: parsed.data });
    if (res.status === 409) return setErrors(["slug: already taken"]);
    if (!res.ok) return setErrors(["Could not save the service."]);
    setEditing(null);
    await refresh();
  }

  const remove = (slug: string) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.services[":slug"].$delete({ param: { slug } });
      setConfirming(null);
      if (!res.ok) return setActionError(`Could not delete ${slug}.`);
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
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    let json: Parameters<typeof client.services.import.$post>[0]["json"];
    try {
      json = JSON.parse(await file.text());
    } catch {
      return setImportResult({ ok: false, lines: ["The file is not valid JSON."] });
    }
    const res = await client.services.import.$post({ json });
    if (res.status === 200) {
      const { created, updated } = await res.json();
      setImportResult({ ok: true, lines: [`Imported: ${created} created, ${updated} updated`] });
      await refresh();
    } else if (res.status === 400) {
      const { issues } = await res.json();
      setImportResult({ ok: false, lines: uniq(issues.map(issueLine)) });
    } else {
      setImportResult({ ok: false, lines: ["Import failed."] });
    }
  }

  const field = (key: keyof FormState) => ({
    value: editing ? String(editing.state[key]) : "",
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      setEditing((cur) => cur && { ...cur, state: { ...cur.state, [key]: e.target.value } }),
  });

  return (
    <section>
      <h2>Services</h2>
      <div className="row">
        <button type="button" onClick={() => edit(null, EMPTY)}>
          New service
        </button>
        <button type="button" onClick={exportBundle}>
          Export
        </button>
        <label>
          Import bundle
          <input type="file" accept="application/json,.json" onChange={importBundle} />
        </label>
      </div>
      {actionError && <p className="error">{actionError}</p>}
      {importResult && (
        <ul className={importResult.ok ? "notice" : "error"}>
          {importResult.lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}

      {editing && (
        <form className="form" noValidate onSubmit={save}>
          <label>
            Slug
            <input {...field("slug")} readOnly={editing.original !== null} />
          </label>
          <label>
            Name
            <input {...field("name")} />
          </label>
          <label>
            Pitch
            <textarea {...field("pitch")} />
          </label>
          <label>
            Price notes
            <textarea {...field("priceNotes")} />
          </label>
          <label>
            Target signals
            <textarea {...field("targetSignals")} placeholder="One per line" />
          </label>
          <label>
            Disqualifiers
            <textarea {...field("disqualifiers")} placeholder="One per line" />
          </label>
          <label>
            Priority weight
            <input type="number" step="0.1" min="0" max="1" {...field("priorityWeight")} />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={editing.state.active}
              onChange={(e) =>
                setEditing(
                  (cur) => cur && { ...cur, state: { ...cur.state, active: e.target.checked } },
                )
              }
            />
            Active
          </label>
          {errors.map((msg) => (
            <p key={msg} className="field-error">
              {msg}
            </p>
          ))}
          <div className="row">
            <button type="submit">Save</button>
            <button type="button" onClick={() => setEditing(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {services.isError && <p className="error">Could not load services.</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Slug</th>
            <th>Priority weight</th>
            <th>Active</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {services.data?.map((s) => (
            <tr key={s.slug}>
              <td>{s.name}</td>
              <td>{s.slug}</td>
              <td>{s.priorityWeight}</td>
              <td>{s.active ? "yes" : "no"}</td>
              <td className="actions">
                <button
                  type="button"
                  aria-label={`Edit ${s.slug}`}
                  onClick={() => edit(s.slug, toFormState(s))}
                >
                  Edit
                </button>
                <button
                  type="button"
                  aria-label={`Rules ${s.slug}`}
                  onClick={() => {
                    setEditing(null);
                    setRuling(s.slug);
                  }}
                >
                  Rules
                </button>
                {confirming === s.slug ? (
                  <>
                    <button type="button" className="danger" onClick={() => remove(s.slug)}>
                      Confirm delete
                    </button>
                    <button type="button" onClick={() => setConfirming(null)}>
                      Keep
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    aria-label={`Delete ${s.slug}`}
                    onClick={() => setConfirming(s.slug)}
                  >
                    Delete
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rulingService && (
        <Suspense fallback={<p className="muted">Loading the rules editor…</p>}>
          <RulesEditor
            key={rulingService.slug}
            service={rulingService}
            onClose={() => setRuling(null)}
          />
        </Suspense>
      )}
    </section>
  );
}
