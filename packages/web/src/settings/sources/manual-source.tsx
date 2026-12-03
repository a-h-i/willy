import { Link } from "@tanstack/react-router";
import { type ManualAdd, ManualRefusalSchema, type SourceView } from "@willy/shared";
import { AddManualCompanySchema } from "@willy/shared/manual";
import { type ReactNode, type SubmitEvent, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { relativeTime } from "../../format";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, TextInput } from "../../ui/field";
import { type FormIssue, useProblems } from "../../ui/form-problems";
import { ListWell } from "../../ui/section";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";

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

/** The Manual source's Add company form, with the adds made so far. */
export function ManualSourcePanel({
  source,
  onAdded,
  onUnsavedChange,
}: {
  source: Extract<SourceView, { kind: "manual" }>;
  onAdded: () => Promise<unknown>;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const [domain, setDomain] = useState("");
  const [added, setAdded] = useState<{ domain: string; companyId: string } | null>(null);
  const [leadId, setLeadId] = useState<string | null>(null);
  const problems = useProblems(["domain"]);
  useUnsaved(domain, onUnsavedChange);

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
        </FormActions>
      </Form>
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
