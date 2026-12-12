import { SIGN_IN_ERRORS, type SignInError } from "@willy/shared";

const SIGN_IN_PATH = "/sign-in";

/** The refusal `/sign-in?error=` carries, `failed` for a code willy doesn't know, or null elsewhere. */
export function readSignInError(): SignInError | null {
  const url = new URL(window.location.href);
  const code = url.searchParams.get("error");
  if (url.pathname !== SIGN_IN_PATH || code === null) return null;
  return SIGN_IN_ERRORS.find((known) => known === code) ?? "failed";
}

/** Removes `?error=` from the sign-in address, keeping the rest of the address. */
export function stripSignInError() {
  const url = new URL(window.location.href);
  if (url.pathname !== SIGN_IN_PATH || !url.searchParams.has("error")) return;
  url.searchParams.delete("error");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

/** Each refusal as a sentence naming the provider. */
export const SIGN_IN_ERROR_TEXT: Record<SignInError, (provider: string) => string> = {
  not_allowed: (p) =>
    `${p} signed you in, but this willy doesn't let that account in. Ask whoever runs willy which accounts it allows.`,
  email_taken: (p) =>
    `Your email already belongs to another willy account, and willy can't link your ${p} sign-in to it. Ask whoever runs willy.`,
  disabled: () => "Your willy account is disabled. A teammate can enable it in Settings.",
  no_email: (p) =>
    `${p} didn't send a usable email address, and willy needs one. Ask whoever runs ${p}.`,
  failed: (p) => `Signing in with ${p} didn't finish. Try again.`,
};
