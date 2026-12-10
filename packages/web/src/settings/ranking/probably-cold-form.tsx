import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type LeadSettings, LeadSettingsSchema } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, NumberInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";
import { toNumber } from "./number";

/** The lead settings: how many days without activity make a lead probably cold. */
export function ProbablyColdForm({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter }) {
  const client = useClient();
  const leads = useQuery({
    queryKey: ["settings", "leads"],
    queryFn: async () => unwrap<LeadSettings>(await client.settings.leads.$get()),
  });
  return (
    <Section title="Leads">
      {leads.isError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          Could not load the lead settings.
        </p>
      )}
      {leads.data && <ProbablyColdFields initial={leads.data} onUnsavedChange={onUnsavedChange} />}
    </Section>
  );
}

function ProbablyColdFields({
  initial,
  onUnsavedChange,
}: {
  initial: LeadSettings;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [days, setDays] = useState(String(initial.probablyColdDays));
  const problems = useProblems(["probablyColdDays"]);
  const [saved, setSaved] = useState(false);
  const { markSaved } = useUnsaved({ days }, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LeadSettingsSchema.safeParse({
          probablyColdDays: toNumber(days),
        });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.settings.leads.$put({ json: parsed.data });
        if (!res.ok) return problems.reply(res, "Could not save the lead settings.");
        problems.clear();
        setSaved(true);
        markSaved();
        await queryClient.invalidateQueries({ queryKey: ["settings", "leads"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Leads" onSubmit={save}>
      <Field
        label="Flag as probably cold after (days)"
        help="Flag a lead after this many days without an entry or a move."
        error={problems.fields.probablyColdDays}
      >
        <NumberInput
          step="1"
          min="1"
          max="365"
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved ? "Leads saved" : undefined}>
        <Button type="submit" variant="default">
          Save leads
        </Button>
      </FormActions>
    </Form>
  );
}
