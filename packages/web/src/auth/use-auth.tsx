import type { Me } from "@willy/shared";
import { createContext, type ReactNode, useContext, useMemo } from "react";

export const AUTH_KEY = ["auth"] as const;

interface Session {
  user: Me;
  attachments: boolean;
  oidc: { name: string } | null;
  passwordLogin: boolean;
}

const SessionContext = createContext<Session | null>(null);
const LockedContext = createContext(false);
const SignOutContext = createContext<(() => Promise<void>) | null>(null);

export function AuthProvider({
  user,
  attachments,
  oidc,
  passwordLogin,
  signOut,
  locked,
  children,
}: Session & { signOut: () => Promise<void>; locked: boolean; children: ReactNode }) {
  const session = useMemo(
    () => ({ user, attachments, oidc, passwordLogin }),
    [user, attachments, oidc, passwordLogin],
  );
  return (
    <SessionContext value={session}>
      <SignOutContext value={signOut}>
        <LockedContext value={locked}>{children}</LockedContext>
      </SignOutContext>
    </SessionContext>
  );
}

/** The signed-in user and what the server offers; throws outside a signed-in tree. */
export function useAuth(): Session {
  const session = useContext(SessionContext);
  if (!session) throw new Error("useAuth needs a signed-in session");
  return session;
}

/** Ends the session, empties the query cache and shows Sign in; rejects when the API refuses. */
export function useSignOut(): () => Promise<void> {
  const signOut = useContext(SignOutContext);
  if (!signOut) throw new Error("useSignOut needs a signed-in session");
  return signOut;
}

/** True while Sign in covers the page; modal layers close so Sign in is reachable. */
export function useSessionLocked(): boolean {
  return useContext(LockedContext);
}
