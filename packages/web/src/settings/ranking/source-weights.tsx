import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LIVE, type SourceView, UpdateSourceSchema } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { useLiveApply } from "../../live/apply";
import { rememberAsOf } from "../../live/as-of";
import { Button } from "../../ui/button";
import { Field, FieldGrid, Form, FormErrors, NumberInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";
import { toNumber } from "./number";

function SourceWeight({
  source,
  onUnsavedChange,
}: {
  source: SourceView;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [weight, setWeight] = useState(String(source.weight));
  const problems = useProblems(["weight"]);
  const { markSaved } = useUnsaved(weight, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = UpdateSourceSchema.safeParse({ weight: toNumber(weight) });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.sources[":id"].$put({
          param: { id: source.id },
          json: { weight: parsed.data.weight },
        });
        if (!res.ok) return problems.reply(res, `Could not save the weight of ${source.name}.`);
        problems.clear();
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["sources"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label={`Source ${source.name}`} onSubmit={save}>
      <Field label={`Weight ${source.name}`} error={problems.fields.weight}>
        <div className="flex gap-3">
          <NumberInput
            step="0.1"
            min="0"
            max="1"
            value={weight}
            onChange={(e) => setWeight(e.target.value)}
          />
          <Button type="submit" aria-label={`Save weight ${source.name}`}>
            Save
          </Button>
        </div>
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
    </Form>
  );
}

/** One weight (0 to 1) per source, each saved on its own. */
export function SourceWeights({
  markUnsaved,
}: {
  markUnsaved?: (form: string) => UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  useLiveApply([LIVE.sources]);
  const sources = useQuery({
    queryKey: ["sources"],
    queryFn: async () => {
      const res = await client.sources.$get();
      rememberAsOf(queryClient, ["sources"], res);
      return unwrap<SourceView[]>(res);
    },
  });
  return (
    <Section title="Source weights">
      {sources.isError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          Could not load sources.
        </p>
      )}
      <FieldGrid>
        {sources.data?.map((s) => (
          <SourceWeight
            key={`${s.id}:${s.weight}`}
            source={s}
            onUnsavedChange={markUnsaved?.(`weight:${s.id}`)}
          />
        ))}
      </FieldGrid>
    </Section>
  );
}
