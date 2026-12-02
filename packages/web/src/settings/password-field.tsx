import { PASSWORD_MAX, PASSWORD_MIN } from "@willy/shared";
import type { ComponentProps } from "react";
import { Field, TextInput } from "../ui/field";

/** True when the password is long enough to submit. */
export const longEnough = (password: string) => password.length >= PASSWORD_MIN;

/** A new-password field with the length rule below it, live as you type. */
export function NewPasswordField({
  label,
  error,
  value,
  onChange,
  ...props
}: {
  label: string;
  error?: string;
  value: string;
  onChange: (value: string) => void;
} & Omit<ComponentProps<"input">, "value" | "onChange">) {
  return (
    <Field label={label} help={`At least ${PASSWORD_MIN} characters`} error={error}>
      <TextInput
        type="password"
        autoComplete="new-password"
        maxLength={PASSWORD_MAX}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...props}
      />
    </Field>
  );
}

/** A read-only username for password managers, so they tie the new password to this account. */
export function AccountHint({ email }: { email: string }) {
  return (
    <input
      type="text"
      className="sr-only"
      autoComplete="username"
      readOnly
      tabIndex={-1}
      aria-hidden="true"
      value={email}
    />
  );
}
