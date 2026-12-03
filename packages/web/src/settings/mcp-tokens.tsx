import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  MCP_TOKEN_NAME_MAX,
  type McpTokenCreated,
  type McpTokenView,
  NewMcpTokenSchema,
} from "@willy/shared";
import { KeyRound } from "lucide-react";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { apiUrl, guarded, unwrap } from "../api";
import { useClient } from "../client-context";
import { relativeTime } from "../format";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Dialog, DialogClose } from "../ui/dialog";
import { EmptyState } from "../ui/empty-state";
import { Field, Form, FormActions, FormErrors, TextInput } from "../ui/field";
import { useProblems } from "../ui/form-problems";
import { RowCard } from "../ui/row-card";
import { ListWell, Section } from "../ui/section";
import { useDeleteFocus } from "../ui/use-delete-focus";

const MCP_TOKENS_KEY = ["account", "mcp-tokens"] as const;
const NAME_KEYS = ["name"] as const;
const ENV_TOKEN = `\${WILLY_MCP_TOKEN}`;

const PRE =
  "m-0 overflow-x-auto whitespace-pre-wrap break-all rounded-md bg-sunken p-4 font-mono text-evidence";

function useMcpTokens() {
  const client = useClient();
  return useQuery({
    queryKey: MCP_TOKENS_KEY,
    queryFn: async () => unwrap<McpTokenView[]>(await client.account["mcp-tokens"].$get()),
  });
}

function CreateTokenForm({ onCreated }: { onCreated: (token: McpTokenCreated) => void }) {
  const client = useClient();
  const [name, setName] = useState("");
  const problems = useProblems(NAME_KEYS);

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = NewMcpTokenSchema.safeParse({ name });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.account["mcp-tokens"].$post({ json: parsed.data });
        if (res.status === 409) {
          return problems.fieldError("name", "You already have a token with that name.");
        }
        if (!res.ok) return problems.reply(res, "Could not create the token.");
        problems.clear();
        onCreated((await res.json()) as McpTokenCreated);
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Create MCP token" onSubmit={submit}>
      <Field label="Name" error={problems.fields.name}>
        <TextInput
          autoComplete="off"
          spellCheck={false}
          maxLength={MCP_TOKEN_NAME_MAX}
          placeholder="Claude Code"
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
  const command = `claude mcp add --scope user --transport http willy ${apiUrl("").replace(/\/+$/, "")}/mcp --header "Authorization: Bearer ${token}"`;
  const copy = async (text: string, copied: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setStatus(copied);
    } catch {
      setStatus("Could not copy. Select the text and copy it by hand.");
    }
  };
  return (
    <div className="flex flex-col gap-4">
      <figure
        ref={block}
        tabIndex={-1}
        aria-label="Token and command"
        className="m-0 flex flex-col gap-3 outline-none"
      >
        <pre className={PRE}>{token}</pre>
        <pre className={PRE}>{command}</pre>
      </figure>
      <p className="m-0 text-caption text-ink-muted">
        Keep it at user scope. In a project's .mcp.json use {ENV_TOKEN} instead of the token itself.
      </p>
      <p className="m-0 text-caption text-ink-muted">willy will not show this token again.</p>
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={() => void copy(token, "Token copied.")}>Copy token</Button>
        <Button onClick={() => void copy(command, "Command copied.")}>Copy command</Button>
        <DialogClose asChild>
          <Button variant="primary">Done</Button>
        </DialogClose>
      </div>
      <p role="status" className="m-0 text-caption text-ink-muted">
        {status}
      </p>
    </div>
  );
}

const facts = (token: McpTokenView) => [
  `Created ${token.createdAt.slice(0, 10)}`,
  token.lastUsedAt ? `Last used ${relativeTime(token.lastUsedAt, Date.now())}` : "Never used",
];

/** Your MCP tokens: create one (shown once with the command to connect), see when each was last used, revoke. */
export function McpTokensSection() {
  const client = useClient();
  const queryClient = useQueryClient();
  const tokens = useMcpTokens();
  const rows = tokens.data ?? [];
  const { wrapper, deleted } = useDeleteFocus(tokens.data);
  const confirmedRevoke = useRef(false);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<McpTokenCreated | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const confirmed = rows.find((t) => t.id === confirming);

  const closeCreate = (open: boolean) => {
    setCreating(open);
    if (!open) setCreated(null);
  };

  const focusControl = (control: string) =>
    wrapper.current?.querySelector<HTMLElement>(`[data-control="${control}"]`)?.focus();

  const failed = (token: McpTokenView) => {
    setActionError(`Could not revoke ${token.name}.`);
    focusControl(`revoke:${token.id}`);
  };

  const revoke = (token: McpTokenView) =>
    guarded(
      async () => {
        setActionError("");
        setNotice("");
        const res = await client.account["mcp-tokens"][":id"].$delete({
          param: { id: token.id },
        });
        if (!res.ok && res.status !== 404) return failed(token);
        deleted(token.id);
        setNotice(res.ok ? `${token.name} is revoked.` : `${token.name} is already gone.`);
        await queryClient.invalidateQueries({ queryKey: MCP_TOKENS_KEY });
        const left = queryClient.getQueryData<McpTokenView[]>(MCP_TOKENS_KEY);
        if (left?.length === 0) focusControl("create");
      },
      () => failed(token),
    );

  const refocus = (event: Event) => {
    if (!confirmedRevoke.current) return;
    confirmedRevoke.current = false;
    event.preventDefault();
  };

  return (
    <div ref={wrapper}>
      <Section
        title="MCP tokens"
        caption="A token lets your own assistant read leads and save drafts as you. It is shown once."
        action={
          <Dialog
            title={created ? "MCP token created" : "Create MCP token"}
            open={creating}
            dismissible={!created}
            onOpenChange={closeCreate}
            trigger={<Button data-control="create">Create token</Button>}
          >
            {created ? (
              <ShownToken token={created.token} />
            ) : (
              <CreateTokenForm
                onCreated={async (token) => {
                  setCreated(token);
                  await queryClient.invalidateQueries({ queryKey: MCP_TOKENS_KEY });
                }}
              />
            )}
          </Dialog>
        }
      >
        <p role="alert" className="m-0 text-caption text-danger-text empty:hidden">
          {tokens.isError ? "Could not load your MCP tokens." : actionError}
        </p>
        {tokens.data && rows.length === 0 && (
          <EmptyState
            icon={KeyRound}
            title="No MCP tokens yet."
            hint="Create one to connect your assistant to willy."
          />
        )}
        {rows.length > 0 && (
          <ListWell label="MCP tokens">
            {rows.map((t) => (
              <RowCard
                key={t.id}
                name={t.name}
                facts={facts(t)}
                actions={
                  <Button
                    size="sm"
                    variant="danger"
                    data-control={`revoke:${t.id}`}
                    aria-label={`Revoke ${t.name}`}
                    onClick={() => setConfirming(t.id)}
                  >
                    Revoke
                  </Button>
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
          description="The assistant using this token can no longer reach willy. This cannot be undone."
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
