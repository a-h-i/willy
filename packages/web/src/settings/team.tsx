import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import {
  EMAIL_MAX,
  NewUserPasswordOptionalSchema,
  NewUserSchema,
  ResetPasswordSchema,
  USER_NAME_MAX,
  type User,
  type UserPage,
} from "@willy/shared";
import { type SubmitEvent, useRef, useState } from "react";
import { guarded, unwrap } from "../api";
import { useAuth } from "../auth/use-auth";
import { waitMessage } from "../auth/wait-message";
import { useClient } from "../client-context";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Dialog, DialogClose } from "../ui/dialog";
import { Field, Form, FormActions, FormErrors, TextInput } from "../ui/field";
import { type FormIssue, useProblems } from "../ui/form-problems";
import { RowCard } from "../ui/row-card";
import { ListWell, Section } from "../ui/section";
import { AccountHint, longEnough, NewPasswordField } from "./password-field";

const USERS_KEY = ["users"] as const;
const ADD_KEYS = ["name", "email", "password"] as const;
const RESET_KEYS = ["password"] as const;

const FIELD_SENTENCES: Record<string, string> = {
  name: "Enter a name.",
  email: "Enter a valid email address.",
};

/** Issues with plain sentences for the name and email fields. */
const plain = (issues: FormIssue[]) =>
  issues.map((issue) => ({
    ...issue,
    message: FIELD_SENTENCES[String(issue.path[0])] ?? issue.message,
  }));

const CHIP =
  "inline-flex h-6 items-center rounded-pill px-3 text-caption text-ink-muted ring-1 ring-inset ring-line-strong";

function AddUserForm({ onAdded }: { onAdded: () => Promise<unknown> }) {
  const client = useClient();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const problems = useProblems(ADD_KEYS);
  const { oidc, passwordLogin } = useAuth();
  const provider = oidc?.name ?? "SSO";

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = passwordLogin
          ? NewUserSchema.safeParse({ name, email, password })
          : NewUserPasswordOptionalSchema.safeParse({ name, email });
        if (!parsed.success) return problems.issues(plain(parsed.error.issues));
        const res = await client.users.$post({ json: parsed.data });
        if (res.status === 409) {
          return problems.fieldError("email", "That email already has an account.");
        }
        if (res.status === 429) return problems.reject(await waitMessage(res));
        if (!res.ok) return problems.reply(res, "Could not add the user.");
        problems.clear();
        await onAdded();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Add user" onSubmit={submit}>
      <Field label="Name" error={problems.fields.name}>
        <TextInput
          autoComplete="off"
          maxLength={USER_NAME_MAX}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label="Email" error={problems.fields.email}>
        <TextInput
          type="email"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={EMAIL_MAX}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      {passwordLogin ? (
        <>
          <NewPasswordField
            label="Initial password"
            error={problems.fields.password}
            value={password}
            onChange={setPassword}
          />
          <p className="m-0 text-caption text-ink-muted">
            Pass the password on yourself; willy sends no email.
          </p>
        </>
      ) : (
        <p className="m-0 text-caption text-ink-muted">
          They sign in with {provider}. willy links their first sign-in to this email when{" "}
          {provider} confirms the address, or the install trusts {provider}'s addresses.
        </p>
      )}
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary" disabled={passwordLogin && !longEnough(password)}>
          Add user
        </Button>
        <DialogClose asChild>
          <Button>Cancel</Button>
        </DialogClose>
      </FormActions>
    </Form>
  );
}

function SetPasswordForm({ user, onDone }: { user: User; onDone: () => Promise<unknown> }) {
  const client = useClient();
  const [password, setPassword] = useState("");
  const problems = useProblems(RESET_KEYS);

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = ResetPasswordSchema.safeParse({ password });
        if (!parsed.success) return problems.issues(plain(parsed.error.issues));
        const res = await client.users[":id"].password.$put({
          param: { id: user.id },
          json: parsed.data,
        });
        if (res.status === 404) return problems.reject("That user no longer exists.");
        if (res.status === 429) return problems.reject(await waitMessage(res));
        if (!res.ok) return problems.reply(res, "Could not set the password.");
        problems.clear();
        await onDone();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label={`Set password for ${user.name}`} onSubmit={submit}>
      <AccountHint email={user.email} />
      <NewPasswordField
        label="New password"
        error={problems.fields.password}
        value={password}
        onChange={setPassword}
      />
      <p className="m-0 text-caption text-ink-muted">
        {user.name} is signed out everywhere. Pass the password on yourself.
      </p>
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary" disabled={!longEnough(password)}>
          Set password
        </Button>
        <DialogClose asChild>
          <Button>Cancel</Button>
        </DialogClose>
      </FormActions>
    </Form>
  );
}

/** The team: add a user, then disable, enable or (while password sign-in is on) reset the password of anyone but yourself. */
export function TeamSection() {
  const client = useClient();
  const queryClient = useQueryClient();
  const wrapper = useRef<HTMLDivElement>(null);
  const [adding, setAdding] = useState(false);
  const [resetting, setResetting] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState<string | null>(null);
  const { passwordLogin } = useAuth();

  const users = useInfiniteQuery({
    queryKey: USERS_KEY,
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: UserPage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) =>
      unwrap<UserPage>(await client.users.$get({ query: pageParam ? { cursor: pageParam } : {} })),
  });
  const rows = users.data?.pages.flatMap((page) => page.items) ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: USERS_KEY });
  const closing = useRef("");
  const resetTarget = rows.find((u) => u.id === resetting);
  const confirmed = rows.find((u) => u.id === confirming);

  const toggle = (u: User) =>
    guarded(async () => {
      setActionError(null);
      const path = client.users[":id"][u.disabledAt ? "enable" : "disable"];
      const res = await path.$post({ param: { id: u.id } });
      if (!res.ok) {
        if (res.status === 404) await refresh();
        return setActionError(`Could not update ${u.name}.`);
      }
      setNotice(`${u.name} is ${u.disabledAt ? "enabled" : "disabled"}.`);
      await refresh();
    }, setActionError);

  const closeControl = (kind: string, id: string, close: () => void) => {
    closing.current = `${kind}:${id}`;
    close();
  };
  const refocus = (event: Event) => {
    event.preventDefault();
    wrapper.current?.querySelector<HTMLElement>(`[data-control="${closing.current}"]`)?.focus();
  };

  const loadMore = async () => {
    const next = await users.fetchNextPage();
    if (!next.hasNextPage) wrapper.current?.querySelector("ul")?.focus();
  };

  return (
    <div ref={wrapper}>
      <Section
        title="Team"
        caption="Everyone here has the same rights."
        action={
          <Dialog
            title="Add user"
            open={adding}
            onOpenChange={setAdding}
            trigger={<Button>Add user</Button>}
          >
            <AddUserForm
              onAdded={async () => {
                await refresh();
                setAdding(false);
                setNotice(
                  users.hasNextPage
                    ? "User added. Load more to see them at the end."
                    : "User added.",
                );
              }}
            />
          </Dialog>
        }
      >
        {actionError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            {actionError}
          </p>
        )}
        {users.isError && (
          <p role="alert" className="m-0 text-caption text-danger-text">
            Could not load the team.
          </p>
        )}
        <ListWell label="Team">
          {rows.map((u) => (
            <RowCard
              key={u.id}
              name={u.name}
              facts={[u.email]}
              chips={
                <>
                  {u.you && <span className={CHIP}>you</span>}
                  {u.disabledAt && <span className={CHIP}>disabled</span>}
                </>
              }
              actions={
                !u.you && (
                  <>
                    <Button
                      size="sm"
                      data-control={`toggle:${u.id}`}
                      aria-label={`${u.disabledAt ? "Enable" : "Disable"} ${u.name}`}
                      onClick={() => setConfirming(u.id)}
                    >
                      {u.disabledAt ? "Enable" : "Disable"}
                    </Button>
                    {passwordLogin && (
                      <Button
                        size="sm"
                        data-control={`reset:${u.id}`}
                        aria-label={`Set password ${u.name}`}
                        onClick={() => setResetting(u.id)}
                      >
                        Set password
                      </Button>
                    )}
                  </>
                )
              }
            />
          ))}
        </ListWell>
        {users.hasNextPage && (
          <Button
            variant="pill"
            className="self-center"
            disabled={users.isFetchingNextPage}
            onClick={() => void loadMore()}
          >
            Load more
          </Button>
        )}
        <p role="status" className="m-0 text-caption text-ink-muted">
          {notice}
        </p>
      </Section>
      {resetTarget && (
        <Dialog
          title={`Set password for ${resetTarget.name}`}
          open
          onOpenChange={(open) => {
            if (!open) closeControl("reset", resetTarget.id, () => setResetting(null));
          }}
          onCloseAutoFocus={refocus}
        >
          <SetPasswordForm
            user={resetTarget}
            onDone={async () => {
              closeControl("reset", resetTarget.id, () => setResetting(null));
              setNotice(`Password set for ${resetTarget.name}.`);
            }}
          />
        </Dialog>
      )}
      {confirmed && (
        <ConfirmDialog
          title={
            confirmed?.disabledAt
              ? `Enable ${confirmed.name}?`
              : `Disable ${confirmed?.name ?? ""}?`
          }
          description={
            confirmed?.disabledAt
              ? "They can sign in again."
              : "They are signed out now and cannot sign in until someone enables them."
          }
          confirmLabel={confirmed?.disabledAt ? "Enable" : "Disable"}
          danger={!confirmed?.disabledAt}
          open
          onOpenChange={(open) => {
            if (!open) closeControl("toggle", confirmed.id, () => setConfirming(null));
          }}
          onCloseAutoFocus={refocus}
          onConfirm={() => {
            if (confirmed) void toggle(confirmed);
          }}
        />
      )}
    </div>
  );
}
