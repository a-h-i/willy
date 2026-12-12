import { EMAIL_MAX, type Me, PASSWORD_MAX, type SignInError } from "@willy/shared";
import { type SubmitEvent, useEffect, useId, useRef, useState } from "react";
import { apiUrl, unwrap } from "../api";
import { useClient } from "../client-context";
import { Button, buttonClass } from "../ui/button";
import { Field, TextInput } from "../ui/field";
import { AuthFrame } from "./auth-frame";
import { SIGN_IN_ERROR_TEXT } from "./sign-in-error";
import { waitMessage } from "./wait-message";

async function failure(res: { status: number; json(): Promise<unknown> }): Promise<string> {
  if (res.status === 401) return "That email and password don't match.";
  if (res.status === 429) return waitMessage(res);
  return "Could not sign in. Try again.";
}

/** The rule between the provider's link and the password form. */
function Or() {
  return (
    <div className="flex items-center gap-3 text-caption text-ink-muted">
      <span className="h-px flex-1 bg-line" />
      or
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

/** The Sign in screen: the provider's link when OIDC is on, the password form when password sign-in is; `email` prefills the address when a session ended under an open page. */
export function SignIn({
  email: known = "",
  oidc,
  passwordLogin,
  oidcError,
  onSignedIn,
}: {
  email?: string;
  oidc: { name: string } | null;
  passwordLogin: boolean;
  oidcError?: SignInError | null;
  onSignedIn: (me: Me) => void;
}) {
  const client = useClient();
  const [email, setEmail] = useState(known);
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [refusal, setRefusal] = useState(() =>
    oidcError ? SIGN_IN_ERROR_TEXT[oidcError](oidc?.name ?? "SSO") : null,
  );
  const [pending, setPending] = useState(false);
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);
  const oidcLink = useRef<HTMLAnchorElement>(null);
  const alertId = useId();

  useEffect(() => {
    if (!passwordLogin) oidcLink.current?.focus();
    else (known ? passwordInput : emailInput).current?.focus();
  }, [known, passwordLogin]);

  const submit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    setRefusal(null);
    try {
      const res = await client.auth.login.$post({ json: { email: email.trim(), password } });
      if (res.ok) return onSignedIn(await unwrap<Me>(res));
      setError(await failure(res));
      setPassword("");
      passwordInput.current?.focus();
    } catch {
      setError("Could not reach the API.");
    } finally {
      setPending(false);
    }
  };

  return (
    <AuthFrame
      title="Sign in"
      below={
        passwordLogin && (
          <p className="m-0 text-caption text-ink-muted">
            Forgot your password? A teammate can set a new one in Settings.
          </p>
        )
      }
    >
      {(error ?? refusal) && (
        <p id={alertId} role="alert" className="m-0 text-label text-danger-text">
          {error ?? refusal}
        </p>
      )}
      {oidc && (
        <a
          ref={oidcLink}
          href={apiUrl("/auth/oidc/start")}
          className={`${buttonClass(passwordLogin ? "default" : "primary")} w-full`}
        >
          Sign in with {oidc.name}
        </a>
      )}
      {oidc && passwordLogin && <Or />}
      {passwordLogin && (
        <form onSubmit={submit} className="flex flex-col gap-4">
          <Field label="Email">
            <TextInput
              ref={emailInput}
              type="email"
              name="email"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={EMAIL_MAX}
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </Field>
          <Field label="Password">
            <TextInput
              ref={passwordInput}
              type="password"
              name="password"
              autoComplete="current-password"
              required
              maxLength={PASSWORD_MAX}
              enterKeyHint="go"
              aria-describedby={error ? alertId : undefined}
              aria-invalid={error ? true : undefined}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </Field>
          <Button
            type="submit"
            variant="primary"
            className="w-full"
            aria-disabled={pending || undefined}
          >
            Sign in
          </Button>
        </form>
      )}
    </AuthFrame>
  );
}
