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
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";
import { toNumber } from "./number";

/** The lead settings: probably-cold days, the posts web search and how long posts are kept. */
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
  const [retention, setRetention] = useState(String(initial.postRetentionDays));
  const problems = useProblems(["probablyColdDays", "postRetentionDays"]);
  const [postSearch, setPostSearch] = useState(initial.postSearch);
  const [saved, setSaved] = useState(false);
  const { markSaved } = useUnsaved({ days, retention, postSearch }, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const parsed = LeadSettingsSchema.safeParse({
          probablyColdDays: toNumber(days),
          postSearch,
          postRetentionDays: toNumber(retention),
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
      <div className="flex max-w-[72ch] flex-col gap-2">
        <Switch
          label="Search the web for founders' posts"
          checked={postSearch}
          onCheckedChange={setPostSearch}
        />
        <p className="m-0 text-caption text-ink-muted">Uses one more search credit per company.</p>
      </div>
      <Field
        label="Keep posts for (days)"
        help="Posts by founders, CEOs and the company are deleted this long after they were published."
        error={problems.fields.postRetentionDays}
      >
        <NumberInput
          step="1"
          min="30"
          max="3650"
          value={retention}
          onChange={(e) => setRetention(e.target.value)}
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
