import {
  type ManualBatchEntry,
  ManualBatchResultSchema,
  ManualPipelineRefusalSchema,
} from "@willy/shared";
import {
  AddManualBatchSchema,
  checkManualEntries,
  csvManualRows,
  type ManualBatchItem,
  splitManualEntries,
} from "@willy/shared/manual";
import {
  type ChangeEvent,
  type ReactNode,
  type SubmitEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, Textarea } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { ListWell } from "../../ui/section";
import { type UnsavedReporter, useUnsaved } from "../../ui/unsaved";

const OUTCOME_TEXT: Record<ManualBatchEntry["outcome"], string> = {
  added: "added",
  addable: "can be added",
  exists: "already found",
  blocklisted: "on blocklist",
  invalid: "invalid",
};

const PREVIEW_DELAY_MS = 300;

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function BatchResult({
  entry,
  leadLink,
}: {
  entry: ManualBatchEntry;
  leadLink: (companyId: string) => ReactNode;
}) {
  return (
    <li className="flex flex-wrap gap-x-3 gap-y-1 rounded-md bg-raised px-4 py-3 text-caption">
      <span className="font-mono text-evidence">{entry.domain ?? entry.input}</span>
      <span>{OUTCOME_TEXT[entry.outcome]}</span>
      {entry.message && <span className="text-ink-muted">{entry.message}</span>}
      {entry.companyId && leadLink(entry.companyId)}
    </li>
  );
}

/** Adds many domains or URLs at once through the Manual pipeline, from pasted text or a .txt or .csv file, with a live preview and each entry's outcome. */
export function ManualBatchForm({
  leadLink,
  onUnsavedChange,
}: {
  leadLink: (companyId: string) => ReactNode;
  onUnsavedChange?: UnsavedReporter;
}) {
  const client = useClient();
  const picker = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [named, setNamed] = useState<{ text: string; entries: ManualBatchItem[] } | null>(null);
  const [results, setResults] = useState<ManualBatchEntry[] | null>(null);
  const [preview, setPreview] = useState<{ key: string; flagged: ManualBatchEntry[] } | null>(null);
  const problems = useProblems(["entries"]);
  useUnsaved(text, onUnsavedChange);

  const entries = splitManualEntries(text);
  const checked = checkManualEntries(entries);
  const typed = checked.entries.filter((e) => "domain" in e).length;
  const live = AddManualBatchSchema.safeParse({ entries });
  const previewKey = live.success
    ? checked.entries.flatMap((e) => ("domain" in e ? [e.domain] : [])).join("\n")
    : "";
  const flagged = preview?.key === previewKey ? preview.flagged : [];
  const valid = typed - flagged.length;
  const invalid = checked.entries.flatMap((e) => ("error" in e ? [e] : []));
  const liveError = entries.length > 0 && !live.success ? live.error.issues[0]?.message : undefined;

  useEffect(() => {
    if (previewKey === "") return;
    let current = true;
    const timer = setTimeout(async () => {
      try {
        const res = await client.manual.companies.batch.$post({
          json: { entries: previewKey.split("\n"), dryRun: true },
        });
        const body = ManualBatchResultSchema.safeParse(res.ok ? await res.json() : null);
        if (!current || !body.success) return;
        const refused = body.data.results.filter(
          (r) => r.outcome === "exists" || r.outcome === "blocklisted",
        );
        setPreview({ key: previewKey, flagged: refused });
      } catch {
        return;
      }
    }, PREVIEW_DELAY_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [client, previewKey]);

  async function readFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    const content = await file.text();
    const csv = file.name.toLowerCase().endsWith(".csv") || file.type === "text/csv";
    const rows: { input: string; name?: string }[] = csv
      ? csvManualRows(content)
      : splitManualEntries(content).map((input) => ({ input }));
    const filled = rows.map((r) => r.input).join("\n");
    setText(filled);
    setNamed(rows.some((r) => r.name !== undefined) ? { text: filled, entries: rows } : null);
  }

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setResults(null);
        const sent = named?.text === text ? named.entries : entries;
        const parsed = AddManualBatchSchema.safeParse({ entries: sent });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.manual.companies.batch.$post({ json: parsed.data });
        if (res.status === 409) {
          const refusal = ManualPipelineRefusalSchema.safeParse(await res.json());
          if (refusal.success) {
            return problems.reject(`Could not add the companies: ${refusal.data.reason}.`);
          }
        }
        if (!res.ok) return problems.reply(res, "Could not add the companies.");
        const body = ManualBatchResultSchema.safeParse(await res.json());
        if (!body.success) return problems.reject("Could not add the companies.");
        problems.clear();
        setText("");
        setNamed(null);
        setResults(body.data.results);
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Add many companies" onSubmit={submit}>
      <Field
        label="Domains"
        help="One per line, or separated by commas, spaces or semicolons; at most 500. Known and blocked domains are flagged below."
        error={liveError ?? problems.fields.entries}
      >
        <Textarea mono rows={6} value={text} onChange={(e) => setText(e.target.value)} />
      </Field>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => picker.current?.click()}>Upload a file</Button>
        <input
          ref={picker}
          type="file"
          accept=".txt,.csv,text/plain,text/csv"
          aria-label="Upload a .txt or .csv file"
          hidden
          onChange={readFile}
        />
        <p role="status" aria-label="Preview" className="m-0 text-caption text-ink-muted">
          {entries.length > 0 &&
            [
              `${valid} valid`,
              flagged.length > 0 && `${flagged.length} known or blocked`,
              invalid.length > 0 && `${invalid.length} invalid`,
              checked.duplicates > 0 && plural(checked.duplicates, "duplicate"),
            ]
              .filter(Boolean)
              .join(", ")}
        </p>
      </div>
      {invalid.length > 0 && (
        <ul
          aria-label="Invalid entries"
          className="m-0 flex max-h-48 list-none flex-col gap-1 overflow-y-auto p-0 text-caption text-danger-text"
        >
          {invalid.map((entry) => (
            <li key={entry.input}>
              <span className="font-mono">{entry.input}</span>: {entry.error}
            </li>
          ))}
        </ul>
      )}
      {flagged.length > 0 && (
        <ul
          aria-label="Known or blocked entries"
          className="m-0 flex max-h-48 list-none flex-col gap-1 overflow-y-auto p-0 text-caption text-ink-muted"
        >
          {flagged.map((entry) => (
            <li key={entry.domain ?? entry.input}>
              <span className="font-mono">{entry.domain ?? entry.input}</span>: {entry.message}
            </li>
          ))}
        </ul>
      )}
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary">
          {valid > 0 ? `Add ${plural(valid, "company", "companies")}` : "Add companies"}
        </Button>
      </FormActions>
      {results && (
        <ListWell label="Batch results">
          {results.map((entry) => (
            <BatchResult key={entry.domain ?? entry.input} entry={entry} leadLink={leadLink} />
          ))}
        </ListWell>
      )}
    </Form>
  );
}
