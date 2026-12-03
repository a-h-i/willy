import { useQuery, useQueryClient } from "@tanstack/react-query";
import { WHO_WE_ARE_MAX, WhoWeAreSaveSchema, type WhoWeAreView } from "@willy/shared";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { type ApiClient, type ChangedSince, editConflict, guarded, unwrap } from "../api";
import { useClient } from "../client-context";
import { spacedThousands } from "../format";
import { Button } from "../ui/button";
import { Field, Form, FormActions, FormErrors, Textarea } from "../ui/field";
import { useProblems } from "../ui/form-problems";
import { Section } from "../ui/section";
import { ChangedSinceNotice, lastChangeLine } from "./services/changed-since";
import { useFocusFirstField } from "./services/edit-bar";

const whoWeAreQuery = (client: ApiClient) => ({
  queryKey: ["whoWeAre"],
  queryFn: async () => unwrap<WhoWeAreView | null>(await client.offer["who-we-are"].$get()),
});

/** Text being edited, with the saved Who we are it was loaded from. */
interface Draft {
  text: string;
  from: WhoWeAreView | null;
}

/** The team's description of itself: a textarea with a live count, saved against the stamp it was loaded at. */
export function WhoWeAre({ onUnsavedChange }: { onUnsavedChange?: (unsaved: boolean) => void }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const saved = useQuery(whoWeAreQuery(client));
  const [draft, setDraft] = useState<Draft | null>(null);
  const [status, setStatus] = useState("");
  const [changed, setChanged] = useState<ChangedSince | null>(null);
  const problems = useProblems(["text"]);
  const root = useRef<HTMLDivElement>(null);
  const focusFirstField = useFocusFirstField(root);
  const view = saved.data ?? null;
  const text = draft?.text ?? view?.text ?? "";
  const unsaved = draft !== null && draft.text !== (draft.from?.text ?? "");

  // biome-ignore lint/correctness/useExhaustiveDependencies: reports only when `unsaved` changes
  useEffect(() => {
    onUnsavedChange?.(unsaved);
    return () => onUnsavedChange?.(false);
  }, [unsaved]);

  const save = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const from = draft ? draft.from : view;
        const parsed = WhoWeAreSaveSchema.safeParse({ text, basedOn: from?.updatedAt ?? null });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.offer["who-we-are"].$put({ json: parsed.data });
        const conflict = await editConflict(res);
        if (conflict && "changedSince" in conflict) {
          problems.clear();
          return setChanged(conflict.changedSince);
        }
        if (!res.ok) return problems.reply(res, "Could not save Who we are.");
        queryClient.setQueryData(["whoWeAre"], (await res.json()) as WhoWeAreView);
        problems.clear();
        setChanged(null);
        setDraft(null);
        setStatus("Saved");
      },
      (msg) => problems.reject(msg),
    );
  };

  const reload = () =>
    guarded(
      async () => {
        const fresh = await queryClient.fetchQuery({ ...whoWeAreQuery(client), staleTime: 0 });
        const edited = draft !== null && draft.text !== (draft.from?.text ?? "");
        setDraft(edited ? { text: draft.text, from: fresh } : null);
        setChanged(null);
        focusFirstField();
      },
      (msg) => problems.reject(msg),
    );

  return (
    <Section title="Who we are" caption={view ? lastChangeLine(view) : undefined}>
      <div ref={root}>
        <Form wide onSubmit={save}>
          <Field
            label="Who we are"
            help={`${spacedThousands(text.length)} / ${spacedThousands(WHO_WE_ARE_MAX)}`}
            error={problems.fields.text}
          >
            <Textarea
              value={text}
              onChange={(e) => {
                setStatus("");
                setDraft({ text: e.target.value, from: draft ? draft.from : view });
              }}
            />
          </Field>
          <FormErrors lines={problems.lines} attempt={problems.attempt} />
          {changed && <ChangedSinceNotice changed={changed} onReload={reload} />}
          <FormActions status={status}>
            <Button type="submit" variant="primary">
              Save
            </Button>
          </FormActions>
        </Form>
      </div>
    </Section>
  );
}
