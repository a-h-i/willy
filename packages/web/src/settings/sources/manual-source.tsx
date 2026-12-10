import { Link } from "@tanstack/react-router";
import {
  type ManualAdd,
  ManualPipelineRefusalSchema,
  ManualRefusalSchema,
  type SourceView,
  UpdateSourceSchema,
} from "@willy/shared";
import { AddManualCompanySchema } from "@willy/shared/manual";
import { type ReactNode, type SubmitEvent, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { relativeTime } from "../../format";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, NumberInput, TextInput } from "../../ui/field";
import { type FormIssue, useProblems } from "../../ui/form-problems";
import { ListWell } from "../../ui/section";
import { type UnsavedReporter, useUnsaved, useUnsavedForms } from "../../ui/unsaved";
import { toNumber } from "../ranking/number";
import { ManualBatchForm } from "./manual-batch";

const OUTCOME_TEXT: Record<ManualAdd["outcome"], string> = {
  added: "added",
  exists: "already found",
  blocklisted: "on blocklist",
};

function LeadLink({ companyId, children }: { companyId: string; children: ReactNode }) {
  return (
    <Link to="/leads/$id" params={{ id: companyId }} className="underline">
      {children}
    </Link>
  );
}

function RecentAdd({ add, now }: { add: ManualAdd; now: number }) {
  const who = add.by ? `by ${add.by.name}` : "by a removed user";
  return (
    <li className="flex flex-wrap gap-x-3 gap-y-1 rounded-md bg-raised px-4 py-3 text-caption">
      <span className="font-mono text-evidence">
        {add.companyId ? <LeadLink companyId={add.companyId}>{add.domain}</LeadLink> : add.domain}
      </span>
      <span>{OUTCOME_TEXT[add.outcome]}</span>
      <span className="text-ink-muted">
        {who}, {relativeTime(add.at, now)}
      </span>
    </li>
  );
}

type ManualView = Extract<SourceView, { kind: "manual" }>;

/** The Manual source's weight (0 to 1), saved on its own. */
function ManualWeight({
  source,
  onSaved,
  onUnsavedChange,
}: {
  source: ManualView;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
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
        if (!res.ok) return problems.reply(res, "Could not save the weight.");
        problems.clear();
        markSaved();
        await onSaved();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label={`${source.name} weight`} onSubmit={save}>
      <Field label="Weight" error={problems.fields.weight}>
        <div className="flex gap-3">
          <NumberInput
            step="0.1"
            min="0"
            max="1"
            value={weight}
            onChange={(e) => setWeight(e.target.value)}
          />
          <Button type="submit" aria-label="Save weight">
            Save
          </Button>
        </div>
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
    </Form>
  );
}

/** The Manual source's weight, Add company and Add many forms, with the adds made so far. */
export function ManualSourcePanel({
  source,
  onAdded,
  onSaved,
  onUnsavedChange,
}: {
  source: ManualView;
  onAdded: () => Promise<unknown>;
  onSaved: () => Promise<unknown>;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const markUnsaved = useUnsavedForms(onUnsavedChange);
  const [domain, setDomain] = useState("");
  const [added, setAdded] = useState<{ domain: string; companyId: string } | null>(null);
  const [leadId, setLeadId] = useState<string | null>(null);
  const [many, setMany] = useState(false);
  const problems = useProblems(["domain"]);
  useUnsaved(domain, markUnsaved("domain"));

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setAdded(null);
        setLeadId(null);
        const parsed = AddManualCompanySchema.safeParse({ domain });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.sources[":id"].companies.$post({
          param: { id: source.id },
          json: parsed.data,
        });
        if (res.status === 400) {
          const body = await res.json();
          const refusal = ManualRefusalSchema.safeParse(body);
          if (refusal.success && refusal.data.issues[0]) {
            const issue = refusal.data.issues[0];
            setLeadId(issue.companyId ?? null);
            return problems.fieldError("domain", issue.message);
          }
          const issues = (body as { issues?: FormIssue[] }).issues;
          return issues?.length
            ? problems.issues(issues)
            : problems.reject("Could not add the company.");
        }
        if (res.status === 409) {
          const refusal = ManualPipelineRefusalSchema.safeParse(await res.json());
          if (refusal.success) {
            return problems.reject(`Could not add the company: ${refusal.data.reason}.`);
          }
        }
        if (!res.ok) return problems.reject("Could not add the company.");
        const body = (await res.json()) as { companyId: string };
        problems.clear();
        setDomain("");
        setAdded({ domain: parsed.data.domain, companyId: body.companyId });
        await onAdded();
      },
      (msg) => problems.reject(msg),
    );
  };

  const now = Date.now();
  return (
    <div className="flex flex-col gap-4">
      <ManualWeight source={source} onSaved={onSaved} onUnsavedChange={markUnsaved("weight")} />
      <Form aria-label="Add company" onSubmit={submit}>
        <Field
          label="Domain"
          error={
            problems.fields.domain && (
              <>
                {problems.fields.domain}
                {leadId && (
                  <>
                    {" "}
                    <LeadLink companyId={leadId}>Open the lead</LeadLink>
                  </>
                )}
              </>
            )
          }
        >
          <TextInput value={domain} onChange={(e) => setDomain(e.target.value)} />
        </Field>
        <FormErrors lines={problems.lines} attempt={problems.attempt} />
        <FormActions
          status={
            added && (
              <>
                Added {added.domain}. <LeadLink companyId={added.companyId}>Open the lead</LeadLink>
              </>
            )
          }
        >
          <Button type="submit" variant="primary">
            Add company
          </Button>
          <Button aria-expanded={many} onClick={() => setMany((open) => !open)}>
            Add many
          </Button>
        </FormActions>
      </Form>
      {many && (
        <ManualBatchForm
          sourceId={source.id}
          onAdded={onAdded}
          leadLink={(companyId) => <LeadLink companyId={companyId}>Open the lead</LeadLink>}
          onUnsavedChange={markUnsaved("batch")}
        />
      )}
      {source.recentAdds.length > 0 && (
        <ListWell label="Recent adds">
          {source.recentAdds.map((add) => (
            <RecentAdd key={add.id} add={add} now={now} />
          ))}
        </ListWell>
      )}
    </div>
  );
}
