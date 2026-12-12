import { ChangePasswordSchema, PASSWORD_MAX } from "@willy/shared";
import { type SubmitEvent, useState } from "react";
import { guarded } from "../api";
import { useAuth, useSignOut } from "../auth/use-auth";
import { waitMessage } from "../auth/wait-message";
import { useClient } from "../client-context";
import { Button } from "../ui/button";
import { Dialog, DialogClose } from "../ui/dialog";
import { Field, Form, FormActions, FormErrors, TextInput } from "../ui/field";
import { useProblems } from "../ui/form-problems";
import { Section } from "../ui/section";
import { McpTokensSection } from "./mcp-tokens";
import { AccountHint, longEnough, NewPasswordField } from "./password-field";

const PASSWORD_KEYS = ["current", "next"] as const;

function ChangePasswordForm({ email, onChanged }: { email: string; onChanged: () => void }) {
  const client = useClient();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const problems = useProblems(PASSWORD_KEYS);

  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    return guarded(
      async () => {
        const parsed = ChangePasswordSchema.safeParse({ current, next });
        if (!parsed.success) return problems.issues(parsed.error.issues);
        const res = await client.auth.password.$put({ json: parsed.data });
        if (res.status === 403) {
          return problems.fieldError("current", "That is not your current password.");
        }
        if (res.status === 429) return problems.reject(await waitMessage(res));
        if (!res.ok) return problems.reply(res, "Could not change the password.");
        problems.clear();
        onChanged();
      },
      (msg) => problems.reject(msg),
    );
  };

  return (
    <Form aria-label="Change password" onSubmit={submit}>
      <AccountHint email={email} />
      <Field label="Current password" error={problems.fields.current}>
        <TextInput
          type="password"
          autoComplete="current-password"
          maxLength={PASSWORD_MAX}
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
        />
      </Field>
      <NewPasswordField
        label="New password"
        error={problems.fields.next}
        value={next}
        onChange={setNext}
      />
      <FormErrors lines={problems.lines} attempt={problems.attempt} />
      <FormActions>
        <Button type="submit" variant="primary" disabled={!longEnough(next) || current === ""}>
          Change password
        </Button>
        <DialogClose asChild>
          <Button>Cancel</Button>
        </DialogClose>
      </FormActions>
    </Form>
  );
}

/** The signed-in user's name and email, their password dialog while password sign-in is on, Sign out and their MCP tokens. */
export function AccountSection() {
  const { user, passwordLogin } = useAuth();
  const signOut = useSignOut();
  const [changing, setChanging] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  return (
    <>
      <Section title="You">
        <div className="flex flex-col gap-1">
          <span className="text-heading">{user.name}</span>
          <span className="text-caption text-ink-muted">{user.email}</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {passwordLogin && (
            <Dialog
              title="Change password"
              open={changing}
              onOpenChange={setChanging}
              trigger={<Button>Change password</Button>}
            >
              <ChangePasswordForm
                email={user.email}
                onChanged={() => {
                  setChanging(false);
                  setNotice("Password changed. Your other sessions were signed out.");
                }}
              />
            </Dialog>
          )}
          <Button
            onClick={() => {
              setError("");
              signOut().catch(() => setError("Could not sign out."));
            }}
          >
            Sign out
          </Button>
        </div>
        <p role="status" className="m-0 text-caption text-ink-muted">
          {notice}
        </p>
        <p role="alert" className="m-0 text-caption text-danger-text empty:hidden">
          {error}
        </p>
      </Section>
      <McpTokensSection />
    </>
  );
}
