import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type FlagCounts,
  FRAGMENT_MAX_CHARS,
  type LeadSettings,
  LeadSettingsSchema,
  type LlmSettings,
  LlmSettingsSchema,
  type LlmStatus,
  type RankingWeights,
  RankingWeightsSchema,
  RegionSchema,
  type SourceView,
  TeamSizeBandSchema,
} from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, issueLine, uniq, unwrap } from "../api";
import { useClient } from "../client-context";

const REGIONS = [...RegionSchema.options, "unknown"] as const;
const BANDS = TeamSizeBandSchema.options;

const toNumber = (text: string) => (text.trim() === "" ? Number.NaN : Number(text));

function Errors({ lines }: { lines: string[] }) {
  return lines.map((line) => (
    <p key={line} className="field-error">
      {line}
    </p>
  ));
}

const strings = (rec: Record<string, number>) =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, String(v)]));

function RankingWeightsForm() {
  const client = useClient();
  const ranking = useQuery({
    queryKey: ["settings", "ranking"],
    queryFn: async () => unwrap<RankingWeights>(await client.settings.ranking.$get()),
  });
  return (
    <>
      {ranking.isError && <p className="error">Could not load the ranking weights.</p>}
      {ranking.data && <RankingWeightsFields initial={ranking.data} />}
    </>
  );
}

function RankingWeightsFields({ initial }: { initial: RankingWeights }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [regions, setRegions] = useState(() => strings(initial.regions));
  const [teamSize, setTeamSize] = useState(() => strings(initial.teamSize));
  const [cutoff, setCutoff] = useState(String(initial.qualifyCutoff));
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);

  const numbers = (rec: Record<string, string>) =>
    Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, toNumber(v)]));

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = RankingWeightsSchema.safeParse({
          regions: numbers(regions),
          teamSize: numbers(teamSize),
          qualifyCutoff: toNumber(cutoff),
        });
        if (!parsed.success) return setErrors(uniq(parsed.error.issues.map(issueLine)));
        const res = await client.settings.ranking.$put({ json: parsed.data });
        if (!res.ok) return setErrors(["Could not save the ranking weights."]);
        setErrors([]);
        setSaved(true);
        await queryClient.invalidateQueries({ queryKey: ["settings", "ranking"] });
      },
      (msg) => setErrors([msg]),
    );
  };

  const weightInput = (label: string, value: string | undefined, set: (value: string) => void) => (
    <label key={label}>
      {label}
      <input
        type="number"
        step="0.1"
        min="0"
        max="1"
        value={value ?? ""}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );

  return (
    <form className="form" noValidate aria-label="Ranking weights" onSubmit={save}>
      <h3>Ranking weights</h3>
      {REGIONS.map((r) =>
        weightInput(`Region weight ${r}`, regions[r], (v) =>
          setRegions((cur) => ({ ...cur, [r]: v })),
        ),
      )}
      {BANDS.map((b) =>
        weightInput(`Team size weight ${b}`, teamSize[b], (v) =>
          setTeamSize((cur) => ({ ...cur, [b]: v })),
        ),
      )}
      <label>
        Qualify cutoff
        <input
          type="number"
          min="0"
          max="100"
          value={cutoff}
          onChange={(e) => setCutoff(e.target.value)}
        />
      </label>
      <Errors lines={errors} />
      <div className="row">
        <button type="submit">Save ranking</button>
        {saved && <span className="notice">Saved</span>}
      </div>
    </form>
  );
}

function ProbablyColdForm() {
  const client = useClient();
  const leads = useQuery({
    queryKey: ["settings", "leads"],
    queryFn: async () => unwrap<LeadSettings>(await client.settings.leads.$get()),
  });
  return (
    <>
      {leads.isError && <p className="error">Could not load the probably-cold setting.</p>}
      {leads.data && <ProbablyColdFields initial={leads.data} />}
    </>
  );
}

function ProbablyColdFields({ initial }: { initial: LeadSettings }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [days, setDays] = useState(String(initial.probablyColdDays));
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LeadSettingsSchema.safeParse({ probablyColdDays: toNumber(days) });
        if (!parsed.success) return setErrors(uniq(parsed.error.issues.map(issueLine)));
        const res = await client.settings.leads.$put({ json: parsed.data });
        if (!res.ok) return setErrors(["Could not save the probably-cold setting."]);
        setErrors([]);
        setSaved(true);
        await queryClient.invalidateQueries({ queryKey: ["settings", "leads"] });
      },
      (msg) => setErrors([msg]),
    );
  };

  return (
    <form className="form" noValidate aria-label="Probably cold" onSubmit={save}>
      <h3>Probably cold</h3>
      <label>
        Flag as probably cold after (days)
        <input
          type="number"
          step="1"
          min="1"
          max="365"
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
      </label>
      <Errors lines={errors} />
      <div className="row">
        <button type="submit">Save probably cold</button>
        {saved && <span className="notice">Saved</span>}
      </div>
    </form>
  );
}

function SourceWeightRow({ source }: { source: SourceView }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [weight, setWeight] = useState(String(source.weight));
  const [error, setError] = useState<string | null>(null);

  const save = () =>
    guarded(async () => {
      setError(null);
      const value = toNumber(weight);
      if (!(value >= 0 && value <= 1)) return setError("weight: must be between 0 and 1");
      const res = await client.sources[":id"].$put({
        param: { id: source.id },
        json: { weight: value },
      });
      if (!res.ok) return setError(`Could not save the weight of ${source.name}.`);
      await queryClient.invalidateQueries({ queryKey: ["sources"] });
    }, setError);

  return (
    <tr>
      <td>{source.name}</td>
      <td>
        <input
          type="number"
          step="0.1"
          min="0"
          max="1"
          aria-label={`Weight ${source.name}`}
          value={weight}
          onChange={(e) => setWeight(e.target.value)}
        />
      </td>
      <td className="actions">
        <button type="button" aria-label={`Save weight ${source.name}`} onClick={save}>
          Save
        </button>
        {error && <span className="field-error">{error}</span>}
      </td>
    </tr>
  );
}

function SourceWeights() {
  const client = useClient();
  const sources = useQuery({
    queryKey: ["sources"],
    queryFn: async () => unwrap<SourceView[]>(await client.sources.$get()),
  });
  return (
    <>
      <h3>Source weights</h3>
      <table>
        <thead>
          <tr>
            <th>Source</th>
            <th>Weight (0–1)</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {sources.data?.map((s) => (
            <SourceWeightRow key={`${s.id}:${s.weight}`} source={s} />
          ))}
        </tbody>
      </table>
    </>
  );
}

function LlmTaskForm() {
  const client = useClient();
  const llm = useQuery({
    queryKey: ["settings", "llm"],
    queryFn: async () => unwrap<LlmSettings>(await client.settings.llm.$get()),
  });
  return llm.data && <LlmTaskFields initial={llm.data} />;
}

const FRAGMENT_HELP =
  "Fragments add facts and priorities. A fragment that changes how strictly to score shifts this task's scores against the rest of the leads.";

function WaitingFits() {
  const client = useClient();
  const status = useQuery({
    queryKey: ["settings", "llm", "status"],
    refetchInterval: 30_000,
    queryFn: async () => unwrap<LlmStatus>(await client.settings.llm.status.$get()),
  });
  const qualify = status.data?.qualify;
  if (!qualify || qualify.offeredBy > 0 || qualify.queuedFits === 0) return null;
  const { queuedFits, model } = qualify;
  return (
    <p className="field-error">{`${queuedFits} fits waiting — no active worker offers ${model}`}</p>
  );
}

function LlmTaskFields({ initial }: { initial: LlmSettings }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [model, setModel] = useState(initial.qualify.model);
  const [fragment, setFragment] = useState(initial.qualify.fragment);
  const [errors, setErrors] = useState<string[]>([]);
  const [saved, setSaved] = useState(false);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LlmSettingsSchema.safeParse({
          qualify: { provider: "ollama", model: model.trim(), fragment },
        });
        if (!parsed.success) return setErrors(uniq(parsed.error.issues.map(issueLine)));
        const res = await client.settings.llm.$put({ json: parsed.data });
        if (res.status === 400) {
          const body = (await res.json()) as { error?: string; issues?: unknown[] };
          return setErrors(
            body.error === "invalid_model"
              ? ["That is not a valid model name."]
              : uniq((body.issues ?? []).map(issueLine)),
          );
        }
        if (!res.ok) return setErrors(["Could not save the qualify settings."]);
        setErrors([]);
        setSaved(true);
        await queryClient.invalidateQueries({ queryKey: ["settings", "llm"] });
      },
      (msg) => setErrors([msg]),
    );
  };

  return (
    <form className="form" noValidate aria-label="LLM task" onSubmit={save}>
      <h3>Qualify LLM task</h3>
      <p>Provider: ollama</p>
      <label>
        Model
        <input value={model} onChange={(e) => setModel(e.target.value)} />
      </label>
      <WaitingFits />
      <label>
        Guidance fragment
        <textarea value={fragment} onChange={(e) => setFragment(e.target.value)} rows={5} />
      </label>
      <p className="muted">{`${fragment.trim().length} / ${FRAGMENT_MAX_CHARS}`}</p>
      <p className="muted">{FRAGMENT_HELP}</p>
      <Errors lines={errors} />
      <div className="row">
        <button type="submit">Save qualify settings</button>
        {saved && <span className="notice">Saved; applies to the next fit a worker picks up</span>}
      </div>
    </form>
  );
}

function FlagCountsList() {
  const client = useClient();
  const counts = useQuery({
    queryKey: ["signals", "flag-counts"],
    queryFn: async () => unwrap<FlagCounts>(await client.signals["flag-counts"].$get()),
  });
  const entries = Object.entries(counts.data ?? {});
  return (
    <>
      <h3>Flagged signals by type</h3>
      {counts.data && entries.length === 0 && <p className="muted">No signals flagged.</p>}
      <ul>
        {entries.map(([type, count]) => (
          <li key={type}>{`${type}: ${count}`}</li>
        ))}
      </ul>
    </>
  );
}

export function RankingSettings() {
  return (
    <section>
      <h2>Ranking</h2>
      <SourceWeights />
      <RankingWeightsForm />
      <ProbablyColdForm />
      <LlmTaskForm />
      <FlagCountsList />
    </section>
  );
}
