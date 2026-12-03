import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type LeadSettings, LeadSettingsSchema } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, NumberInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";
import { Switch } from "../../ui/switch";
import { toNumber } from "./number";

/** The days without an entry or a move after which a lead is flagged probably cold. */
export function ProbablyColdForm() {
  const client = useClient();
  const leads = useQuery({
    queryKey: ["settings", "leads"],
    queryFn: async () => unwrap<LeadSettings>(await client.settings.leads.$get()),
  });
  return (
    <Section title="Probably cold">
      {leads.isError && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          Could not load the probably-cold setting.
        </p>
      )}
      {leads.data && <ProbablyColdFields initial={leads.data} />}
    </Section>
  );
}

function ProbablyColdFields({ initial }: { initial: LeadSettings }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [days, setDays] = useState(String(initial.probablyColdDays));
  const problems = useProblems(["probablyColdDays"]);
  const [postSearch, setPostSearch] = useState(initial.postSearch);
  const [saved, setSaved] = useState(false);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LeadSettingsSchema.safeParse({
          probablyColdDays: toNumber(days),
          postSearch,
        });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.settings.leads.$put({ json: parsed.data });
        if (!res.ok) return problems.reply(res, "Could not save the probably-cold setting.");
        problems.clear();
        setSaved(true);
        await queryClient.invalidateQueries({ queryKey: ["settings", "leads"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Probably cold" onSubmit={save}>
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
      <div className="flex max-w-[72ch] flex-col gap-2">
        <Switch
          label="Search the web for founders' posts"
          checked={postSearch}
          onCheckedChange={setPostSearch}
        />
        <p className="m-0 text-caption text-ink-muted">Uses one more search credit per company.</p>
      </div>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions status={saved ? "Probably cold saved" : undefined}>
        <Button type="submit" variant="default">
          Save probably cold
        </Button>
      </FormActions>
    </Form>
  );
}
