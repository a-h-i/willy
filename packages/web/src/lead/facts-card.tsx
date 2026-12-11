import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type EntityFacts,
  type FactFinding,
  type UserFindingRequest,
  UserFindingRequestSchema,
} from "@willy/shared/engine";
import { ListChecks } from "lucide-react";
import { type ReactNode, useState } from "react";
import { failureLines, guarded, unwrap } from "../api";
import { useClient } from "../client-context";
import { shortDate } from "../format";
import { Button } from "../ui/button";
import { Card } from "../ui/card";
import { ClampedText } from "../ui/clamped-text";
import { EmptyState } from "../ui/empty-state";
import { ExternalLink } from "../ui/external-link";
import { Field, Form, FormActions, FormErrors, Textarea, TextInput } from "../ui/field";
import { RowCard } from "../ui/row-card";
import { ListWell, Section } from "../ui/section";

type Fact = EntityFacts["facts"][number];

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === "" ||
  (Array.isArray(value) && value.every(isEmpty)) ||
  (typeof value === "object" && value !== null && Object.values(value).every(isEmpty));

/** A JSON value as plain text: a list joined, an object as `key: value`, an empty value left out. */
function plain(value: unknown): string {
  if (Array.isArray(value)) {
    const parts = value.filter((item) => !isEmpty(item)).map(plain);
    return parts.join(value.some((item) => typeof item === "object") ? "; " : ", ");
  }
  if (typeof value === "object" && value !== null) {
    return Object.entries(value)
      .filter(([, item]) => !isEmpty(item))
      .map(([key, item]) => `${key}: ${plain(item)}`)
      .join(", ");
  }
  return String(value);
}

/** A value as one line: a string as it is, the brief's markdown, anything else as plain text, `empty` when nothing is in it. */
function valueText(kind: string, value: FactFinding["value"]): string {
  if (typeof value === "string") return value;
  if (kind === "research.brief" && typeof value === "object" && value !== null) {
    const markdown = (value as { markdown?: unknown }).markdown;
    if (typeof markdown === "string") return markdown;
  }
  if (isEmpty(value)) return "empty";
  const items = (value as { items?: unknown }).items;
  const only =
    typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 1;
  return plain(only && Array.isArray(items) ? items : value);
}

/** Whether the finding is a research brief written without a web search. */
const withoutSearch = (finding: FactFinding) =>
  finding.kind === "research.brief" &&
  typeof finding.value === "object" &&
  finding.value !== null &&
  (finding.value as { searched?: unknown }).searched === false;

/** Where a finding came from, when it was seen, and the kind it is stored under when that is not `under`. */
function provenance(finding: FactFinding, under: string): ReactNode[] {
  const { url, quote } = finding.source;
  const person = finding.sourceKind === "user";
  return [
    person && `entered by ${finding.by?.name ?? "a person"}`,
    url !== undefined && <ExternalLink href={url}>{url}</ExternalLink>,
    quote !== undefined && `“${quote}”`,
    withoutSearch(finding) && "written without web search",
    `seen ${shortDate(finding.seenAt)}`,
    finding.kind !== under && `from ${finding.kind}`,
  ].filter((part) => part !== false);
}

const FIELDS = ["value", "source.url", "source.quote"] as const;
type FieldKey = (typeof FIELDS)[number];

/** The request the form's text makes, or the first error of every field at once. */
function draftOf(
  kind: string,
  text: string,
  url: string,
  quote: string,
): { request?: UserFindingRequest; errors: Partial<Record<FieldKey, string>> } {
  let value: unknown;
  let validJson = true;
  try {
    value = JSON.parse(text);
  } catch {
    validJson = false;
  }
  const source = {
    ...(url.trim() === "" ? {} : { url: url.trim() }),
    ...(quote.trim() === "" ? {} : { quote: quote.trim() }),
  };
  const parsed = UserFindingRequestSchema.safeParse({
    kind,
    value: validJson ? value : 0,
    ...(Object.keys(source).length === 0 ? {} : { source }),
  });
  if (parsed.success && validJson) return { request: parsed.data, errors: {} };
  const errors: Partial<Record<FieldKey, string>> = validJson
    ? {}
    : { value: "must be valid JSON" };
  if (parsed.success) return { errors };
  for (const issue of parsed.error.issues) {
    const path = issue.path.map(String).join(".");
    const key = FIELDS.find((field) => path === field || path.startsWith(`${field}.`)) ?? "value";
    errors[key] ??= issue.message;
  }
  return { errors };
}

/** Enters a person's finding of `kind` in place of `current`: a JSON value, and optionally where it comes from; a field shows its error once it is changed or Save is tried. */
function CorrectForm({
  companyId,
  kind,
  current,
  onSaved,
}: {
  companyId: string;
  kind: string;
  current: FactFinding | null;
  onSaved: () => Promise<void>;
}) {
  const client = useClient();
  const [text, setText] = useState(current ? JSON.stringify(current.value, null, 2) : "");
  const [url, setUrl] = useState("");
  const [quote, setQuote] = useState("");
  const [sending, setSending] = useState(false);
  const [lines, setLines] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [touched, setTouched] = useState<FieldKey[]>([]);
  const [tried, setTried] = useState(false);
  const { request, errors } = draftOf(kind, text, url, quote);
  const shown = (key: FieldKey) => (tried || touched.includes(key) ? errors[key] : undefined);
  const touch = (key: FieldKey) =>
    setTouched((keys) => (keys.includes(key) ? keys : [...keys, key]));

  const fail = (found: string[]) => {
    setLines(found);
    setAttempt((n) => n + 1);
  };
  const save = async () => {
    setTried(true);
    if (!request) return fail(["Fix the marked fields first."]);
    setSending(true);
    setLines([]);
    await guarded(
      async () => {
        const res = await client.entities[":type"][":id"].evidence.$post({
          param: { type: "company", id: companyId },
          json: request,
        });
        if (res.ok) await onSaved();
        else fail(await failureLines(res, "Could not save the correction."));
      },
      (line) => fail([line]),
    );
    setSending(false);
  };

  return (
    <Form
      onSubmit={(event) => {
        event.preventDefault();
        return save();
      }}
    >
      <Field label="Value (JSON)" error={shown("value")}>
        <Textarea
          mono
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            touch("value");
          }}
        />
      </Field>
      <Field label="Source URL" help="Optional" error={shown("source.url")}>
        <TextInput
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            touch("source.url");
          }}
        />
      </Field>
      <Field label="Quote" help="Optional" error={shown("source.quote")}>
        <TextInput
          value={quote}
          onChange={(e) => {
            setQuote(e.target.value);
            touch("source.quote");
          }}
        />
      </Field>
      <FormErrors lines={lines} attempt={attempt} />
      <FormActions>
        <Button type="submit" variant="primary" disabled={sending}>
          Save
        </Button>
      </FormActions>
    </Form>
  );
}

function FactRows({
  companyId,
  fact,
  onFlag,
  onChanged,
}: {
  companyId: string;
  fact: Fact;
  onFlag: (finding: FactFinding, flagged: boolean) => void;
  onChanged: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const { kind, combined, current, flagged } = fact;
  const kindName = <span className="font-mono text-evidence">{kind}</span>;
  return (
    <>
      <RowCard
        name={kindName}
        label={kind}
        facts={
          current
            ? [
                <ClampedText
                  key="value"
                  label={kind}
                  text={valueText(kind, current.value)}
                  className="text-body text-ink"
                />,
                ...provenance(current, kind),
                ...(combined
                  ? ["Combines several findings; Flag removes only the one named here."]
                  : []),
              ]
            : ["No current value"]
        }
        actions={
          current && (
            <Button
              size="sm"
              aria-label={combined ? `Flag ${current.kind} in ${kind}` : `Flag ${kind}`}
              onClick={() => onFlag(current, true)}
            >
              Flag
            </Button>
          )
        }
        open={open}
        onOpenChange={setOpen}
        toggleLabel="Correct"
      >
        <CorrectForm
          key={current?.evidenceId ?? "none"}
          companyId={companyId}
          kind={kind}
          current={current}
          onSaved={async () => {
            await onChanged();
            setOpen(false);
          }}
        />
      </RowCard>
      {flagged.map((finding) => (
        <RowCard
          key={finding.evidenceId}
          name={<span className="font-mono text-evidence text-ink-muted">{finding.kind}</span>}
          chips={<span className="text-caption text-flag-flagged">flagged</span>}
          facts={[
            <ClampedText
              key="value"
              label={finding.kind}
              text={valueText(finding.kind, finding.value)}
            />,
            ...provenance(finding, finding.kind),
          ]}
          actions={
            <Button
              size="sm"
              aria-label={`Unflag ${finding.kind} seen ${shortDate(finding.seenAt)}`}
              onClick={() => onFlag(finding, false)}
            >
              Unflag
            </Button>
          }
        />
      ))}
    </>
  );
}

/** What is held about the company, per kind a fit reads: the current finding with Correct and Flag, and the flagged ones with Unflag. */
export function FactsCard({ companyId }: { companyId: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [problem, setProblem] = useState<string | null>(null);
  const [showEmpty, setShowEmpty] = useState(false);
  const facts = useQuery({
    queryKey: ["lead", companyId, "facts"],
    queryFn: async () =>
      unwrap<EntityFacts>(
        await client.entities.company[":id"].facts.$get({ param: { id: companyId } }),
      ),
  });

  const changed = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["lead", companyId, "facts"] }),
      queryClient.invalidateQueries({ queryKey: ["lead", companyId, "readiness"] }),
    ]);
  };
  const setFlag = (finding: FactFinding, flagged: boolean) => {
    setProblem(null);
    void guarded(async () => {
      const flag = client.evidence[":id"].flag;
      const param = { id: finding.evidenceId };
      const res = await (flagged ? flag.$put({ param }) : flag.$delete({ param }));
      if (!res.ok) setProblem(`Could not ${flagged ? "flag" : "unflag"} the finding.`);
      await changed();
    }, setProblem);
  };

  const rows = facts.data?.facts;
  const empty = (rows ?? []).filter(
    (f) => f.current !== null && isEmpty(f.current.value) && f.flagged.length === 0,
  );
  const shown = showEmpty ? rows : rows?.filter((f) => !empty.includes(f));
  return (
    <Section title="Facts">
      {facts.isError && <p className="m-0 text-danger-text">Could not load the facts.</p>}
      {problem && (
        <p role="alert" className="m-0 text-caption text-danger-text">
          {problem}
        </p>
      )}
      {rows && rows.length === 0 && (
        <Card>
          <EmptyState
            icon={ListChecks}
            title="Nothing is known about this company yet."
            hint="What the pipelines find about the company shows here, to correct or flag."
          />
        </Card>
      )}
      {shown && shown.length > 0 && (
        <ListWell label="Facts">
          {shown.map((fact) => (
            <FactRows
              key={fact.kind}
              companyId={companyId}
              fact={fact}
              onFlag={setFlag}
              onChanged={changed}
            />
          ))}
        </ListWell>
      )}
      {!showEmpty && empty.length > 0 && (
        <p className="m-0 flex flex-wrap items-center gap-2 text-caption text-ink-muted">
          <span>{`Empty: ${empty.map((f) => f.kind).join(", ")}`}</span>
          <Button variant="pill" size="sm" onClick={() => setShowEmpty(true)}>
            Show empty
          </Button>
        </p>
      )}
    </Section>
  );
}
