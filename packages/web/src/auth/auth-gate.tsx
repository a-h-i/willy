import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AuthStatus, Me } from "@willy/shared";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { onUnauthorized, unwrap } from "../api";
import { useClient } from "../client-context";
import { Button } from "../ui/button";
import { SetUp } from "./set-up";
import { readSetupCode, stripSetupCode } from "./setup-link";
import { SignIn } from "./sign-in";
import { readSignInError, stripSignInError } from "./sign-in-error";
import { AUTH_KEY, AuthProvider } from "./use-auth";

function Blank({ children }: { children?: ReactNode }) {
  return (
    <main className="grid min-h-dvh place-items-center bg-surface p-6 font-sans text-ink">
      {children}
    </main>
  );
}

/** Asks who is signed in; shows Set up, Sign in or the app, and keeps the app mounted under Sign in when a session ends. */
export function AuthGate({ children }: { children: ReactNode }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const status = useQuery({
    queryKey: AUTH_KEY,
    queryFn: async () => unwrap<AuthStatus>(await client.auth.status.$get()),
    retry: false,
    networkMode: "always",
  });
  const [held, setHeld] = useState<Me | null>(null);
  const [linkedCode] = useState(readSetupCode);
  const [oidcError, setOidcError] = useState(readSignInError);
  const focusBefore = useRef<Element | null>(null);

  useEffect(stripSetupCode, []);
  useEffect(stripSignInError, []);

  const data = status.data;
  const user = data?.user ?? null;
  if (user && !held) setHeld(user);
  const sameUser = user && held && user.id === held.id ? user : held;
  const switching = user !== null && held !== null && user.id !== held.id;

  const reask = useCallback(
    () => queryClient.invalidateQueries({ queryKey: AUTH_KEY }),
    [queryClient],
  );
  useEffect(
    () =>
      onUnauthorized(() => {
        if (!document.querySelector("[data-session-layer]")) {
          focusBefore.current = document.activeElement;
        }
        void reask();
      }),
    [reask],
  );

  useEffect(() => {
    if (!switching || !data) return;
    queryClient.clear();
    queryClient.setQueryData(AUTH_KEY, data);
    setHeld(data.user);
  }, [switching, data, queryClient]);

  const locked = held !== null && user === null && data?.setupRequired === false;
  useEffect(() => {
    if (!locked) return;
    const stillOffline = () => {
      if (onlineManager.isOnline()) onlineManager.setOnline(false);
    };
    onlineManager.setOnline(false);
    const stop = onlineManager.subscribe(stillOffline);
    return () => {
      stop();
      onlineManager.setOnline(navigator.onLine);
    };
  }, [locked]);
  useEffect(() => {
    if (locked || !focusBefore.current) return;
    if (focusBefore.current instanceof HTMLElement && focusBefore.current.isConnected) {
      focusBefore.current.focus();
    }
    focusBefore.current = null;
  }, [locked]);

  const signedIn = (me: Me) => {
    setOidcError(null);
    queryClient.setQueryData(AUTH_KEY, {
      setupRequired: false,
      attachments: data?.attachments ?? false,
      oidc: data?.oidc ?? null,
      passwordLogin: data?.passwordLogin ?? true,
      user: me,
    } satisfies AuthStatus);
    if (held?.id === me.id) void queryClient.invalidateQueries();
  };

  const signOut = async () => {
    const res = await client.auth.logout.$post();
    if (!res.ok) throw new Error(`sign-out failed (${res.status})`);
    queryClient.clear();
    queryClient.setQueryData(AUTH_KEY, {
      setupRequired: false,
      attachments: data?.attachments ?? false,
      oidc: data?.oidc ?? null,
      passwordLogin: data?.passwordLogin ?? true,
      user: null,
    } satisfies AuthStatus);
    setHeld(null);
  };

  if (!data) {
    if (!status.isError) return <Blank />;
    return (
      <Blank>
        <div className="flex flex-col items-start gap-4">
          <p role="alert" className="m-0 text-body">
            Could not reach the API.
          </p>
          <Button onClick={() => void status.refetch()}>Try again</Button>
        </div>
      </Blank>
    );
  }
  if (data.setupRequired)
    return <SetUp linkedCode={linkedCode} onCreated={signedIn} onTaken={() => void reask()} />;
  if (!held)
    return (
      <SignIn
        oidc={data.oidc}
        passwordLogin={data.passwordLogin}
        oidcError={oidcError}
        onSignedIn={signedIn}
      />
    );
  if (switching) return <Blank />;

  return (
    <AuthProvider
      user={sameUser ?? held}
      attachments={data.attachments}
      oidc={data.oidc}
      passwordLogin={data.passwordLogin}
      signOut={signOut}
      locked={locked}
    >
      <div key={held.id} inert={locked} aria-hidden={locked || undefined} className="contents">
        {children}
      </div>
      {locked && (
        <div
          data-session-layer
          className="fixed inset-0 z-50 overflow-auto overscroll-contain bg-surface"
        >
          <SignIn
            email={held.email}
            oidc={data.oidc}
            passwordLogin={data.passwordLogin}
            onSignedIn={signedIn}
          />
        </div>
      )}
    </AuthProvider>
  );
}
