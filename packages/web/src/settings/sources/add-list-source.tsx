import { CreateSourceSchema } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded } from "../../api";
import { useClient } from "../../client-context";
import { Button } from "../../ui/button";
import { DialogClose } from "../../ui/dialog";
import { Field, Form, FormActions, FormErrors, TextInput } from "../../ui/field";
import { useProblems } from "../../ui/form-problems";
import { EMPTY_LIST, LIST_ERROR_KEYS, ListConfigFields, listConfigCandidate } from "./source-form";

const ADD_ERROR_KEYS = ["name", ...LIST_ERROR_KEYS] as const;

/** The form that adds a list source; `onCreated` runs once the API has stored it. */
export function AddListSource({ onCreated }: { onCreated: () => Promise<unknown> }) {
  const client = useClient();
  const [name, setName] = useState("");
  const [list, setList] = useState(EMPTY_LIST);
  const problems = useProblems(ADD_ERROR_KEYS);

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = CreateSourceSchema.safeParse({ name, config: listConfigCandidate(list) });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.sources.$post({ json: parsed.data });
        if (res.status === 409) return problems.fieldError("name", "Name is already taken.");
        if (!res.ok) return problems.reply(res, "Could not add the source.");
        problems.clear();
        setName("");
        setList(EMPTY_LIST);
        await onCreated();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Add list source" onSubmit={submit}>
      <Field label="Source name" error={problems.fields.name}>
        <TextInput value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <ListConfigFields value={list} onChange={setList} errors={problems.fields} />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary">
          Add source
        </Button>
        <DialogClose asChild>
          <Button>Cancel</Button>
        </DialogClose>
      </FormActions>
    </Form>
  );
}
