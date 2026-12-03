import { useQuery, useQueryClient } from "@tanstack/react-query";
import { BlocklistSchema } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded, unwrap } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { Field, Form, FormActions, FormErrors, Textarea } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { Section } from "../../ui/section";
import { type UnsavedReporter, useReportUnsaved } from "../../ui/unsaved";

/** The domain blocklist: one domain per line, saved as a whole. */
export function Blocklist({ onUnsavedChange }: { onUnsavedChange?: UnsavedReporter } = {}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<string | null>(null);
  const problems = useProblems(["domains"]);
  const [saved, setSaved] = useState(false);

  const blocklist = useQuery({
    queryKey: ["blocklist"],
    queryFn: async () => unwrap<{ domains: string[] }>(await client.settings.blocklist.$get()),
  });
  const loaded = blocklist.data !== undefined;
  const stored = blocklist.data?.domains.join("\n") ?? "";
  const text = draft ?? stored;
  useReportUnsaved(draft !== null && draft !== stored, onUnsavedChange);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        setSaved(false);
        const domains = text
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean);
        const parsed = BlocklistSchema.safeParse({ domains });
        if (!parsed.success)
          return problems.issues(
            parsed.error.issues.map((i) =>
              i.path[0] === "domains" && typeof i.path[1] === "number"
                ? { ...i, message: `Domain ${i.path[1] + 1}: ${i.message}` }
                : i,
            ),
          );
        const res = await client.settings.blocklist.$put({ json: parsed.data });
        if (!res.ok) return problems.reply(res, "Could not save the blocklist.");
        problems.clear();
        setDraft(null);
        setSaved(true);
        await queryClient.invalidateQueries({ queryKey: ["blocklist"] });
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Section title="Domain blocklist">
      <Form aria-label="Domain blocklist" onSubmit={save}>
        {blocklist.isError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            Could not load the blocklist.
          </p>
        )}
        <Field label="Blocked domains" error={problems.fields.domains}>
          <Textarea
            mono
            value={text}
            disabled={!loaded}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="One domain per line"
          />
        </Field>
        <FormErrors lines={problems.lines} attempt={problems.attempt} />
        <FormActions status={saved ? "Blocklist saved" : undefined}>
          <Button type="submit" disabled={!loaded}>
            Save blocklist
          </Button>
        </FormActions>
      </Form>
    </Section>
  );
}
