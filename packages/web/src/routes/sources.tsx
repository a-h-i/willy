import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BlocklistSchema,
  CreateSourceSchema,
  SourceConfigSchemas,
  type SourceView,
  UpdateSourceSchema,
} from "@willy/shared";
import { type ChangeEvent, type FormEvent, useEffect, useState } from "react";
import { failureLines, guarded, issueLine, uniq, unwrap } from "../api";
import { useClient } from "../client-context";
import { relativeTime } from "../format";
import { RankingSettings } from "./ranking-settings";

const QUEUED_MS = 60_000;
const TICK_MS = 5000;

type Kind = SourceView["kind"];

interface ListConfigState {
  url: string;
  format: string;
  name: string;
  domain: string;
  country: string;
  tags: string;
  status: string;
  extraColumns: string;
  resolver: string;
}

interface EditState {
  name: string;
  intervalHours: string;
  maxNewPerRun: string;
  enabled: boolean;
  hnMode: string;
  list: ListConfigState;
  maxTeamSize: string;
  regionsInclude: string;
  regionsExclude: string;
  maxAgeDays: string;
  excludeStatuses: string;
}

const EMPTY_LIST: ListConfigState = {
  url: "",
  format: "markdown",
  name: "",
  domain: "",
  country: "",
  tags: "",
  status: "",
  extraColumns: "",
  resolver: "",
};

const toCsv = (items: string[]) => items.join(", ");
const fromCsv = (text: string) =>
  text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const blankToUndefined = (text: string) => (text.trim() === "" ? undefined : text.trim());
const numberOrNull = (text: string) => (text.trim() === "" ? null : Number(text));
const numberOrNaN = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));

function listConfigCandidate(s: ListConfigState) {
  return {
    url: s.url.trim(),
    format: s.format,
    columns: {
      name: blankToUndefined(s.name),
      domain: blankToUndefined(s.domain),
      country: blankToUndefined(s.country),
      tags: blankToUndefined(s.tags),
      status: blankToUndefined(s.status),
    },
    extraColumns: fromCsv(s.extraColumns),
    resolver: blankToUndefined(s.resolver),
  };
}

function hours(minutes: number, decimals = 1) {
  const scale = 10 ** decimals;
  return String(Math.round((minutes / 60) * scale) / scale);
}

function toEditState(s: SourceView): EditState {
  const list =
    s.kind === "list"
      ? {
          url: s.config.url,
          format: s.config.format,
          name: s.config.columns.name,
          domain: s.config.columns.domain,
          country: s.config.columns.country ?? "",
          tags: s.config.columns.tags ?? "",
          status: s.config.columns.status ?? "",
          extraColumns: toCsv(s.config.extraColumns),
          resolver: s.config.resolver ?? "",
        }
      : EMPTY_LIST;
  return {
    name: s.name,
    intervalHours: hours(s.intervalMinutes, 4),
    maxNewPerRun: String(s.maxNewPerRun),
    enabled: s.enabled,
    hnMode: s.kind === "hn" ? s.config.mode : "show_hn",
    list,
    maxTeamSize: s.filters.maxTeamSize === null ? "" : String(s.filters.maxTeamSize),
    regionsInclude: toCsv(s.filters.regionsInclude),
    regionsExclude: toCsv(s.filters.regionsExclude),
    maxAgeDays: s.filters.maxAgeDays === null ? "" : String(s.filters.maxAgeDays),
    excludeStatuses: toCsv(s.filters.excludeStatuses),
  };
}

function configCandidate(kind: Kind, f: EditState) {
  if (kind === "yc") return {};
  if (kind === "hn") return { mode: f.hnMode };
  return listConfigCandidate(f.list);
}

const FILTER_KEYS = [
  "maxTeamSize",
  "regionsInclude",
  "regionsExclude",
  "maxAgeDays",
  "excludeStatuses",
] as const;

const editIssue = (i: { path: PropertyKey[]; message: string }) =>
  issueLine(i.path[0] === "intervalMinutes" ? { ...i, path: ["Interval (hours)"] } : i);

/** Validates the edit form; returns a PUT body of only the changed fields, or the field errors. */
function validateEdit(kind: Kind, f: EditState, initial: EditState) {
  const config = SourceConfigSchemas[kind].safeParse(configCandidate(kind, f));
  const body = UpdateSourceSchema.safeParse({
    name: f.name,
    intervalMinutes: Math.round(numberOrNaN(f.intervalHours) * 60),
    maxNewPerRun: numberOrNaN(f.maxNewPerRun),
    enabled: f.enabled,
    config: config.success ? config.data : undefined,
    filters: {
      maxTeamSize: numberOrNull(f.maxTeamSize),
      regionsInclude: fromCsv(f.regionsInclude),
      regionsExclude: fromCsv(f.regionsExclude),
      maxAgeDays: numberOrNull(f.maxAgeDays),
      excludeStatuses: fromCsv(f.excludeStatuses),
    },
  });
  const errors = [
    ...(config.success
      ? []
      : config.error.issues.map((i) => issueLine({ ...i, path: ["config", ...i.path] }))),
    ...(body.success ? [] : body.error.issues.map(editIssue)),
  ];
  if (errors.length > 0 || !body.success || !config.success) return { errors: uniq(errors) };

  const changed: Record<string, unknown> = {};
  const all = body.data;
  if (f.name !== initial.name) changed.name = all.name;
  if (f.intervalHours !== initial.intervalHours) changed.intervalMinutes = all.intervalMinutes;
  if (f.maxNewPerRun !== initial.maxNewPerRun) changed.maxNewPerRun = all.maxNewPerRun;
  if (f.enabled !== initial.enabled) changed.enabled = all.enabled;
  if (JSON.stringify(configCandidate(kind, f)) !== JSON.stringify(configCandidate(kind, initial))) {
    changed.config = all.config;
  }
  if (FILTER_KEYS.some((k) => f[k] !== initial[k])) changed.filters = all.filters;
  return { body: changed };
}

function LastRun({ run, now }: { run: SourceView["lastRun"]; now: number }) {
  if (!run) return <>never</>;
  const reasons = Object.entries(run.dropReasons)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([reason, count]) => `${reason} ×${count}`);
  return (
    <>
      {relativeTime(run.startedAt, now)}: found {run.found} / dropped {run.dropped}
      {reasons.length > 0 && ` (${reasons.join(", ")})`} / new {run.created} / merged {run.merged}
    </>
  );
}

function ListConfigFields({
  value,
  onChange,
}: {
  value: ListConfigState;
  onChange: (next: ListConfigState) => void;
}) {
  const field = (key: keyof ListConfigState) => ({
    value: value[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      onChange({ ...value, [key]: e.target.value }),
  });
  return (
    <>
      <label>
        URL
        <input {...field("url")} />
      </label>
      <label>
        Format
        <select {...field("format")}>
          <option value="markdown">markdown</option>
          <option value="csv">csv</option>
        </select>
      </label>
      <label>
        Name column
        <input {...field("name")} />
      </label>
      <label>
        Domain column
        <input {...field("domain")} />
      </label>
      <label>
        Country column
        <input {...field("country")} />
      </label>
      <label>
        Tags column
        <input {...field("tags")} />
      </label>
      <label>
        Status column
        <input {...field("status")} />
      </label>
      <label>
        Extra columns
        <input {...field("extraColumns")} placeholder="Comma-separated" />
      </label>
      <label>
        Resolver
        <select {...field("resolver")}>
          <option value="">none</option>
          <option value="europeanremote">europeanremote</option>
        </select>
      </label>
    </>
  );
}

function ErrorList({ errors }: { errors: string[] }) {
  return errors.map((msg) => (
    <p key={msg} className="field-error">
      {msg}
    </p>
  ));
}

function EditPanel({
  source,
  onClose,
  onSaved,
}: {
  source: SourceView;
  onClose: () => void;
  onSaved: () => Promise<unknown>;
}) {
  const client = useClient();
  const [initial] = useState(() => toEditState(source));
  const [state, setState] = useState(initial);
  const [errors, setErrors] = useState<string[]>([]);

  const text = (key: keyof Omit<EditState, "list" | "enabled">) => ({
    value: state[key],
    onChange: (e: ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
      setState((cur) => ({ ...cur, [key]: e.target.value })),
  });

  const save = (e: FormEvent) => {
    e.preventDefault();
    return guarded(
      async () => {
        const result = validateEdit(source.kind, state, initial);
        if (!result.body) return setErrors(result.errors);
        if (Object.keys(result.body).length === 0) return setErrors(["No changes"]);
        const res = await client.sources[":id"].$put({
          param: { id: source.id },
          json: result.body,
        });
        if (res.status === 409) return setErrors(["name: already taken"]);
        if (!res.ok) return setErrors(await failureLines(res, "Could not save the source."));
        await onSaved();
        onClose();
      },
      (msg) => setErrors([msg]),
    );
  };

  return (
    <form className="form" noValidate aria-label={`Edit ${source.name}`} onSubmit={save}>
      <h3>Edit {source.name}</h3>
      <label>
        Name
        <input {...text("name")} />
      </label>
      <label>
        Interval (hours)
        <input type="number" step="any" {...text("intervalHours")} />
      </label>
      <label>
        Max new per run
        <input type="number" {...text("maxNewPerRun")} />
      </label>
      <label className="check">
        <input
          type="checkbox"
          checked={state.enabled}
          onChange={(e) => setState((cur) => ({ ...cur, enabled: e.target.checked }))}
        />
        Enabled
      </label>
      {source.kind === "hn" && (
        <label>
          Mode
          <select {...text("hnMode")}>
            <option value="show_hn">show_hn</option>
            <option value="who_is_hiring">who_is_hiring</option>
          </select>
        </label>
      )}
      {source.kind === "list" && (
        <ListConfigFields
          value={state.list}
          onChange={(list) => setState((cur) => ({ ...cur, list }))}
        />
      )}
      <label>
        Max team size
        <input type="number" {...text("maxTeamSize")} placeholder="No limit" />
      </label>
      <label>
        Regions include
        <input {...text("regionsInclude")} placeholder="Comma-separated" />
      </label>
      <label>
        Regions exclude
        <input {...text("regionsExclude")} placeholder="Comma-separated" />
      </label>
      <label>
        Max age days
        <input type="number" {...text("maxAgeDays")} placeholder="None" />
      </label>
      <label>
        Excluded statuses
        <input {...text("excludeStatuses")} placeholder="Comma-separated" />
      </label>
      <ErrorList errors={errors} />
      <div className="row">
        <button type="submit">Save</button>
        <button type="button" onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}

function AddListSource({ onCreated }: { onCreated: () => Promise<unknown> }) {
  const client = useClient();
  const [name, setName] = useState("");
  const [list, setList] = useState(EMPTY_LIST);
  const [errors, setErrors] = useState<string[]>([]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = CreateSourceSchema.safeParse({ name, config: listConfigCandidate(list) });
        if (!parsed.success) return setErrors(uniq(parsed.error.issues.map(issueLine)));
        const res = await client.sources.$post({ json: parsed.data });
        if (res.status === 409) return setErrors(["name: already taken"]);
        if (!res.ok) return setErrors(await failureLines(res, "Could not add the source."));
        setErrors([]);
        setName("");
        setList(EMPTY_LIST);
        await onCreated();
      },
      (msg) => setErrors([msg]),
    );
  };

  return (
    <form className="form" noValidate aria-label="Add list source" onSubmit={submit}>
      <h3>Add list source</h3>
      <label>
        Source name
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </label>
      <ListConfigFields value={list} onChange={setList} />
      <ErrorList errors={errors} />
      <div className="row">
        <button type="submit">Add source</button>
      </div>
    </form>
  );
}

function BlocklistEditor() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);

  const blocklist = useQuery({
    queryKey: ["blocklist"],
    queryFn: async () => unwrap<{ domains: string[] }>(await client.settings.blocklist.$get()),
  });
  const loaded = blocklist.data !== undefined;
  const text = draft ?? blocklist.data?.domains.join("\n") ?? "";

  const save = (e: FormEvent) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const domains = text
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const parsed = BlocklistSchema.safeParse({ domains });
        if (!parsed.success) return setErrors(uniq(parsed.error.issues.map(issueLine)));
        const res = await client.settings.blocklist.$put({ json: parsed.data });
        if (!res.ok) return setErrors(await failureLines(res, "Could not save the blocklist."));
        setErrors([]);
        setDraft(null);
        setSaved(true);
        await queryClient.invalidateQueries({ queryKey: ["blocklist"] });
      },
      (msg) => setErrors([msg]),
    );
  };

  return (
    <form className="form" noValidate aria-label="Domain blocklist" onSubmit={save}>
      <h3>Domain blocklist</h3>
      <label>
        Blocked domains
        <textarea
          value={text}
          disabled={!loaded}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="One domain per line"
        />
      </label>
      {blocklist.isError && <p className="error">Could not load the blocklist.</p>}
      <ErrorList errors={errors} />
      {saved && <p className="notice">Blocklist saved</p>}
      <div className="row">
        <button type="submit" disabled={!loaded}>
          Save blocklist
        </button>
      </div>
    </form>
  );
}

export function SourcesScreen() {
  const client = useClient();
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  // Source id -> the lastRun.startedAt seen and the time Run now was clicked.
  const [queued, setQueued] = useState<Record<string, { startedAt: string | null; at: number }>>(
    {},
  );
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const sources = useQuery({
    queryKey: ["sources"],
    refetchInterval: 5000,
    queryFn: async () => unwrap<SourceView[]>(await client.sources.$get()),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["sources"] });
  const editing = sources.data?.find((s) => s.id === editingId);

  const toggle = (s: SourceView, enabled: boolean) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.sources[":id"].$put({ param: { id: s.id }, json: { enabled } });
      if (!res.ok) return setActionError(`Could not update ${s.name}.`);
      await refresh();
    }, setActionError);

  const runNow = (s: SourceView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.sources[":id"].run.$post({ param: { id: s.id } });
      if (!res.ok) return setActionError(`Could not queue ${s.name}.`);
      const at = Date.now();
      setNow(at);
      setQueued((cur) => ({ ...cur, [s.id]: { startedAt: s.lastRun?.startedAt ?? null, at } }));
    }, setActionError);

  const remove = (s: SourceView) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.sources[":id"].$delete({ param: { id: s.id } });
      setConfirming(null);
      if (res.status === 409) return setActionError(`${s.name} is a built-in source.`);
      if (!res.ok) return setActionError(`Could not delete ${s.name}.`);
      if (editingId === s.id) setEditingId(null);
      await refresh();
    }, setActionError);

  const isQueued = (s: SourceView) => {
    const entry = queued[s.id];
    return (
      entry !== undefined &&
      entry.startedAt === (s.lastRun?.startedAt ?? null) &&
      now - entry.at < QUEUED_MS
    );
  };

  return (
    <section>
      <h2>Sources</h2>
      {actionError && <p className="error">{actionError}</p>}
      {sources.isError && <p className="error">Could not load sources.</p>}
      <table>
        <thead>
          <tr>
            <th>Name</th>
            <th>Kind</th>
            <th>Enabled</th>
            <th>Every</th>
            <th>Last run</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {sources.data?.map((s) => (
            <tr key={s.id}>
              <td>{s.name}</td>
              <td>{s.kind}</td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`Enable ${s.name}`}
                  checked={s.enabled}
                  onChange={(e) => toggle(s, e.target.checked)}
                />
              </td>
              <td>every {hours(s.intervalMinutes)} h</td>
              <td>
                <LastRun run={s.lastRun} now={now} />
              </td>
              <td className="actions">
                <button
                  type="button"
                  aria-label={`Edit ${s.name}`}
                  onClick={() => setEditingId(s.id)}
                >
                  Edit
                </button>
                <button type="button" aria-label={`Run ${s.name} now`} onClick={() => runNow(s)}>
                  Run now
                </button>
                {isQueued(s) && <span className="notice">queued</span>}
                {s.kind === "list" &&
                  (confirming === s.id ? (
                    <>
                      <button
                        type="button"
                        className="danger"
                        aria-label={`Confirm delete ${s.name}`}
                        onClick={() => remove(s)}
                      >
                        Confirm delete
                      </button>
                      <button
                        type="button"
                        aria-label={`Keep ${s.name}`}
                        onClick={() => setConfirming(null)}
                      >
                        Keep
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      aria-label={`Delete ${s.name}`}
                      onClick={() => setConfirming(s.id)}
                    >
                      Delete
                    </button>
                  ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {editing && (
        <EditPanel
          key={editing.id}
          source={editing}
          onClose={() => setEditingId(null)}
          onSaved={refresh}
        />
      )}
      <AddListSource onCreated={refresh} />
      <BlocklistEditor />
      <RankingSettings />
    </section>
  );
}
