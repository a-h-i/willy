import { Link } from "@tanstack/react-router";
import { ManualPipelineRefusalSchema, ManualRefusalSchema } from "@willy/shared";
import { AddManualCompanySchema } from "@willy/shared/manual";
import { type ReactNode, type SubmitEvent, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, TextInput } from "../../ui/field";
import { type FormIssue, useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";
import { type UnsavedReporter, useUnsaved, useUnsavedForms } from "../../ui/unsaved";
import { Blocklist } from "./blocklist";
import { ManualBatchForm } from "./manual-batch";

function LeadLink({ companyId, children }: { companyId: string; children: ReactNode }) {
  return (
    <Link to="/leads/$id" params={{ id: companyId }} className="underline">
      {children}
    </Link>
  );
}

/** Add company and Add many, which run the Manual pipeline, then the domain blocklist. */
export function AddCompaniesSection({
  onUnsavedChange,
}: {
  onUnsavedChange?: UnsavedReporter;
} = {}) {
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
        const res = await client.manual.companies.$post({ json: parsed.data });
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
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <div className="flex flex-col gap-8">
      <Section
        title="Add companies"
        caption={
          <>
            Each add runs the Manual pipeline. Scheduled sources run as pipelines: turn one on or
            off, or change how often it runs, on its pipeline's Schedule node in{" "}
            <Link to="/pipelines" className="text-ink underline underline-offset-2">
              Pipelines
            </Link>
            .
          </>
        }
      >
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
                  Added {added.domain}.{" "}
                  <LeadLink companyId={added.companyId}>Open the lead</LeadLink>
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
            leadLink={(companyId) => <LeadLink companyId={companyId}>Open the lead</LeadLink>}
            onUnsavedChange={markUnsaved("batch")}
          />
        )}
      </Section>
      <Blocklist onUnsavedChange={markUnsaved("blocklist")} />
    </div>
  );
}
