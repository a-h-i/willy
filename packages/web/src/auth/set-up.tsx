import {
  EMAIL_MAX,
  EmailSchema,
  type Me,
  PASSWORD_MAX,
  PASSWORD_MIN,
  PasswordSchema,
  USER_NAME_MAX,
  UserNameSchema,
} from "@willy/shared";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { failureLines, unwrap } from "../api";
import { useClient } from "../client-context";
import { Button } from "../ui/button";
import { Field, TextInput } from "../ui/field";
import { AuthFrame } from "./auth-frame";
import { waitMessage } from "./wait-message";

function passwordRule(length: number): string {
  if (length === 0) return `At least ${PASSWORD_MIN} characters.`;
  if (length < PASSWORD_MIN) return `${PASSWORD_MIN - length} more characters needed.`;
  return "Long enough.";
}

/** The Set up screen: creates the first account; `onCreated` receives it, `onTaken` runs when one already exists. */
export function SetUp({
  linkedCode: linked,
  onCreated,
  onTaken,
}: {
  linkedCode: string;
  onCreated: (me: Me) => void;
  onTaken: () => void;
}) {
  const client = useClient();
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; email?: string }>({});
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [typedCode, setTypedCode] = useState("");
  const [codeRefused, setCodeRefused] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const code = linked && !codeRefused ? linked : typedCode.trim();

  useEffect(() => {
    nameInput.current?.focus();
  }, []);

  const submit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (pending) return;
    const invalid = {
      ...(!UserNameSchema.safeParse(name).success && { name: "Enter a name." }),
      ...(!EmailSchema.safeParse(email).success && { email: "Enter a valid email address." }),
    };
    setFieldErrors(invalid);
    if (Object.keys(invalid).length > 0) return;
    setPending(true);
    setErrors([]);
    try {
      const res = await client.auth.setup.$post({
        json: { code, name: name.trim(), email: email.trim(), password },
      });
      if (res.ok) return onCreated(await unwrap<Me>(res));
      if (res.status === 409) return onTaken();
      if (res.status === 403) setCodeRefused(true);
      else if (res.status === 429) setErrors([await waitMessage(res)]);
      else setErrors(await failureLines(res, "Could not create the account. Try again."));
    } catch {
      setErrors(["Could not reach the API."]);
    } finally {
      setPending(false);
    }
  };

  return (
    <AuthFrame title="Create the first account">
      <p className="m-0 text-body text-ink-muted">
        You're the first one in. Everyone you add later has the same rights.
      </p>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <Field label="Name" error={fieldErrors.name}>
          <TextInput
            ref={nameInput}
            name="name"
            autoComplete="name"
            required
            maxLength={USER_NAME_MAX}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label="Email" error={fieldErrors.email}>
          <TextInput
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
        <Field label="Password" help={passwordRule(password.length)}>
          <TextInput
            type="password"
            name="new-password"
            autoComplete="new-password"
            required
            minLength={PASSWORD_MIN}
            maxLength={PASSWORD_MAX}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </Field>
        {(!linked || codeRefused) && (
          <Field
            label="Setup code"
            help="It is in the API's log"
            error={codeRefused ? "That setup code isn't right." : undefined}
          >
            <TextInput
              name="setup-code"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
              maxLength={64}
              enterKeyHint="go"
              value={typedCode}
              onChange={(e) => setTypedCode(e.target.value)}
            />
          </Field>
        )}
        {errors.map((line) => (
          <p key={line} role="alert" className="m-0 text-label text-danger-text">
            {line}
          </p>
        ))}
        <Button
          type="submit"
          variant="primary"
          className="w-full"
          disabled={!PasswordSchema.safeParse(password).success}
          aria-disabled={pending || undefined}
        >
          Create account
        </Button>
      </form>
    </AuthFrame>
  );
}
