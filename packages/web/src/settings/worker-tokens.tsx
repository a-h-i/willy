import { useQueryClient } from "@tanstack/react-query";
import { NewWorkerSchema, WORKER_NAME_MAX, type WorkerInfo, type WorkerToken } from "@willy/shared";
import { Truck } from "lucide-react";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { apiUrl, guarded } from "../api";
import { useClient } from "../client-context";
import { relativeTime } from "../format";
import { useWorkers, WORKERS_KEY } from "../system/use-workers";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Dialog, DialogClose } from "../ui/dialog";
import { EmptyState } from "../ui/empty-state";
import { Field, Form, FormActions, FormErrors, TextInput } from "../ui/field";
import { useProblems } from "../ui/form-problems";
import { RowCard } from "../ui/row-card";
import { ListWell, Section } from "../ui/section";

const NAME_KEYS = ["name"] as const;

const CHIP =
  "inline-flex h-6 items-center rounded-pill px-3 text-caption text-ink-muted ring-1 ring-inset ring-line-strong";

function CreateTokenForm({ onCreated }: { onCreated: (token: WorkerToken) => void }) {
  const client = useClient();
  const [name, setName] = useState("");
  const problems = useProblems(NAME_KEYS);

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = NewWorkerSchema.safeParse({ name });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.workers.$post({ json: parsed.data });
        if (res.status === 409) {
          return problems.fieldError("name", "A worker already has that name.");
        }
        if (!res.ok) return problems.reply(res, "Could not create the token.");
        problems.clear();
        onCreated((await res.json()) as WorkerToken);
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Create token" onSubmit={submit}>
      <Field label="Name" error={problems.fields.name}>
        <TextInput
          autoComplete="off"
          spellCheck={false}
          maxLength={WORKER_NAME_MAX}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary">
          Create
        </Button>
        <DialogClose asChild>
          <Button>Cancel</Button>
        </DialogClose>
      </FormActions>
    </Form>
  );
}

function ShownToken({ token }: { token: string }) {
  const [status, setStatus] = useState("");
  const block = useRef<HTMLElement>(null);
  useEffect(() => block.current?.focus(), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(token);
      setStatus("Copied.");
    } catch {
      setStatus("Could not copy. Select the token and copy it by hand.");
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <figure
        ref={block}
        tabIndex={-1}
        aria-label="Worker environment"
        className="m-0 outline-none"
      >
        <pre className="m-0 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-sunken p-4 font-mono text-evidence">
          {`WILLY_API_URL=${apiUrl("").replace(/\/+$/, "")} WILLY_WORKER_TOKEN=${token} bun run worker`}
        </pre>
      </figure>
      <p className="m-0 text-caption text-ink-muted">willy will not show this token again.</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => void copy()}>Copy token</Button>
        <DialogClose asChild>
          <Button variant="primary">Done</Button>
        </DialogClose>
        <p role="status" className="m-0 text-caption text-ink-muted">
          {status}
        </p>
      </div>
    </div>
  );
}

const sessionCount = (n: number) => `${n} live ${n === 1 ? "session" : "sessions"}`;

function facts(worker: WorkerInfo) {
  const used = worker.lastSeenAt
    ? `Last used ${relativeTime(worker.lastSeenAt, Date.now())}`
    : "Never used";
  const live = worker.sessions.length;
  return [
    `Created ${worker.createdAt.slice(0, 10)}`,
    used,
    ...(live > 0 ? [sessionCount(live)] : []),
  ];
}

/** Worker tokens: create one (shown once), see when each was last used and its live sessions, revoke. */
export function WorkerTokensSection() {
  const client = useClient();
  const queryClient = useQueryClient();
  const wrapper = useRef<HTMLDivElement>(null);
  const confirmedRevoke = useRef(false);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<WorkerToken | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);

  const workers = useWorkers();
  const rows = workers.data ?? [];
  const confirmed = rows.find((w) => w.id === confirming);

  const closeCreate = (open: boolean) => {
    setCreating(open);
    if (!open) setCreated(null);
  };

  const focusRevoke = (id: string) =>
    wrapper.current?.querySelector<HTMLElement>(`[data-control="revoke:${id}"]`)?.focus();

  const revoke = (worker: WorkerInfo) =>
    guarded(async () => {
      setActionError(null);
      const res = await client.workers[":id"].revoke.$post({ param: { id: worker.id } });
      if (!res.ok) {
        if (res.status === 404) await queryClient.invalidateQueries({ queryKey: WORKERS_KEY });
        confirmedRevoke.current = false;
        focusRevoke(worker.id);
        return setActionError(`Could not revoke ${worker.name}.`);
      }
      setNotice(`${worker.name} is revoked.`);
      await queryClient.invalidateQueries({ queryKey: WORKERS_KEY });
    }, setActionError);

  const refocus = (event: Event) => {
    event.preventDefault();
    if (confirmedRevoke.current) {
      confirmedRevoke.current = false;
      return wrapper.current?.querySelector("ul")?.focus();
    }
    if (confirming) focusRevoke(confirming);
  };

  return (
    <div ref={wrapper}>
      <Section
        title="Worker tokens"
        caption="A token lets one worker claim jobs. It is shown once."
        action={
          <Dialog
            title={created ? "Worker token created" : "Create token"}
            open={creating}
            dismissible={!created}
            onOpenChange={closeCreate}
            trigger={<Button>Create token</Button>}
          >
            {created ? (
              <ShownToken token={created.token} />
            ) : (
              <CreateTokenForm
                onCreated={async (token) => {
                  setCreated(token);
                  await queryClient.invalidateQueries({ queryKey: WORKERS_KEY });
                }}
              />
            )}
          </Dialog>
        }
      >
        {actionError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            {actionError}
          </p>
        )}
        {workers.isError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            Could not load the worker tokens.
          </p>
        )}
        {workers.data && rows.length === 0 && (
          <EmptyState
            icon={Truck}
            title="No one's on the road."
            hint="Create a token to start a worker."
          />
        )}
        {rows.length > 0 && (
          <ListWell label="Worker tokens">
            {rows.map((w) => (
              <RowCard
                key={w.id}
                name={w.name}
                facts={facts(w)}
                chips={w.revokedAt && <span className={CHIP}>revoked</span>}
                actions={
                  !w.revokedAt && (
                    <Button
                      size="sm"
                      variant="danger"
                      data-control={`revoke:${w.id}`}
                      aria-label={`Revoke ${w.name}`}
                      onClick={() => setConfirming(w.id)}
                    >
                      Revoke
                    </Button>
                  )
                }
              />
            ))}
          </ListWell>
        )}
        <p role="status" className="m-0 text-caption text-ink-muted">
          {notice}
        </p>
      </Section>
      {confirmed && (
        <ConfirmDialog
          title={`Revoke ${confirmed.name}?`}
          description={`Every worker using this token stops claiming jobs. This cannot be undone.${
            confirmed.sessions.length > 0
              ? ` Revoking ends its ${sessionCount(confirmed.sessions.length)}.`
              : ""
          }`}
          confirmLabel="Revoke"
          danger
          open
          onOpenChange={(open) => {
            if (!open) setConfirming(null);
          }}
          onCloseAutoFocus={refocus}
          onConfirm={() => {
            confirmedRevoke.current = true;
            void revoke(confirmed);
          }}
        />
      )}
    </div>
  );
}
