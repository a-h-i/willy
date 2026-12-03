import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type RankingWeights,
  RankingWeightsSchema,
  RegionSchema,
  TeamSizeBandSchema,
} from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, FieldGrid, Form, FormActions, FormErrors, NumberInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";
import { toNumber } from "./number";

const REGIONS = [...RegionSchema.options, "unknown"] as const;
const BANDS = TeamSizeBandSchema.options;
const KEYS = [
  ...REGIONS.map((r) => `regions.${r}`),
  ...BANDS.map((b) => `teamSize.${b}`),
  "qualifyCutoff",
];

const strings = (rec: Record<string, number>) =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, String(v)]));
const numbers = (rec: Record<string, string>) =>
  Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, toNumber(v)]));

/** Region and team-size weights and the qualify cutoff, saved together. */
export function WeightsForm({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter }) {
  const client = useClient();
  const ranking = useQuery({
    queryKey: ["settings", "ranking"],
    queryFn: async () => unwrap<RankingWeights>(await client.settings.ranking.$get()),
  });
  return (
    <Section title="Ranking weights">
      {ranking.isError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          Could not load the ranking weights.
        </p>
      )}
      {ranking.data && <WeightsFields initial={ranking.data} onUnsavedChange={onUnsavedChange} />}
    </Section>
  );
}

function WeightsFields({
  initial,
  onUnsavedChange,
}: {
  initial: RankingWeights;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [regions, setRegions] = useState(() => strings(initial.regions));
  const [teamSize, setTeamSize] = useState(() => strings(initial.teamSize));
  const [cutoff, setCutoff] = useState(String(initial.qualifyCutoff));
  const problems = useProblems(KEYS);
  const [saved, setSaved] = useState(false);
  const { markSaved } = useUnsaved({ regions, teamSize, cutoff }, onUnsavedChange);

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
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.settings.ranking.$put({ json: parsed.data });
        if (!res.ok) return problems.reply(res, "Could not save the ranking weights.");
        problems.clear();
        setSaved(true);
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["settings", "ranking"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  const weight = (
    key: string,
    label: string,
    value: string | undefined,
    set: (value: string) => void,
  ) => (
    <Field key={key} label={label} error={problems.fields[key]}>
      <NumberInput
        step="0.1"
        min="0"
        max="1"
        value={value ?? ""}
        onChange={(e) => set(e.target.value)}
      />
    </Field>
  );

  return (
    <Form aria-label="Ranking weights" onSubmit={save}>
      <FieldGrid>
        {REGIONS.map((r) =>
          weight(`regions.${r}`, `Region weight ${r}`, regions[r], (v) =>
            setRegions((cur) => ({ ...cur, [r]: v })),
          ),
        )}
        {BANDS.map((b) =>
          weight(`teamSize.${b}`, `Team size weight ${b}`, teamSize[b], (v) =>
            setTeamSize((cur) => ({ ...cur, [b]: v })),
          ),
        )}
        <Field label="Qualify cutoff" error={problems.fields.qualifyCutoff}>
          <NumberInput
            min="0"
            max="100"
            value={cutoff}
            onChange={(e) => setCutoff(e.target.value)}
          />
        </Field>
      </FieldGrid>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved ? "Ranking weights saved" : undefined}>
        <Button type="submit">Save ranking</Button>
      </FormActions>
    </Form>
  );
}
