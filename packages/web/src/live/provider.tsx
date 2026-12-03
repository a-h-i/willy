import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { BEAT_MISSING_AFTER_MS, LIVE, type LiveToken } from "@willy/shared";
import {
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { type ApiClient, unwrap } from "../api";
import { useSessionLocked } from "../auth/use-auth";
import { useClient } from "../client-context";
import { type Connect, type LiveConnection, natsConnect } from "./connection";
import { type Live, LiveContext, type LiveState, LiveSubjects } from "./subscriptions";
import { invalidateAll } from "./throttle";

const REMINT_UNDER_MS = 3_600_000;
const OFF_AFTER_MS = 30_000;
const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const RETRY_JITTER = 0.3;

type Timer = ReturnType<typeof setTimeout>;

interface SessionDeps {
  client: () => ApiClient;
  connect: () => Connect;
  queryClient: QueryClient;
  onState: (state: LiveState) => void;
}

/** One tab's live connection: mints when needed, connects, and reconnects with backoff until stopped. */
class LiveSession {
  readonly subjects = new LiveSubjects();
  #deps: SessionDeps;
  #token: { url: string; expiresAt: number } | null = null;
  #conn: LiveConnection | null = null;
  #run = 0;
  #running = false;
  #failures = 0;
  #retry: Timer | null = null;
  #off: Timer | null = null;
  #beatTimer: Timer | null = null;
  #shown: LiveState = "reconnecting";

  constructor(deps: SessionDeps) {
    this.#deps = deps;
    this.subjects.add(LIVE.resync, () => invalidateAll(deps.queryClient));
    this.subjects.add(LIVE.beat, () => this.#beat());
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    const run = ++this.#run;
    this.#armOff();
    void this.#attempt(run);
  }

  stop(): void {
    this.#running = false;
    this.#run++;
    this.#clearTimers();
    this.#failures = 0;
    const conn = this.#conn;
    this.#conn = null;
    this.subjects.detach();
    void conn?.close();
  }

  async #attempt(run: number): Promise<void> {
    try {
      const url = await this.#url();
      if (run !== this.#run) return;
      if (url === null) {
        if (this.#failures === 0) invalidateAll(this.#deps.queryClient);
        return this.#halt();
      }
      const conn = await this.#deps.connect()(url);
      if (run !== this.#run) {
        void conn.close();
        return;
      }
      this.#connected(conn, run);
    } catch {
      if (run !== this.#run) return;
      if (this.#shown === "live") this.#show("reconnecting");
      if (this.#failures === 0) invalidateAll(this.#deps.queryClient);
      if (this.#failures >= 1) this.#token = null;
      this.#retryLater(run);
    }
  }

  /** The WebSocket URL, minting a token when the last one has under an hour left; null when the server is not live. */
  async #url(): Promise<string | null> {
    if (this.#token && this.#token.expiresAt - Date.now() >= REMINT_UNDER_MS)
      return this.#token.url;
    const res = await this.#deps.client().live.token.$post();
    const token = await unwrap<LiveToken>(res);
    if (!token.live) return null;
    this.#token = { url: token.url, expiresAt: Date.parse(token.expiresAt) };
    return token.url;
  }

  #connected(conn: LiveConnection, run: number): void {
    this.#conn = conn;
    this.#failures = 0;
    this.#clearTimers();
    this.subjects.attach(conn);
    this.#show("live");
    this.#armBeat();
    invalidateAll(this.#deps.queryClient);
    void conn.closed.then(() => {
      if (this.#conn !== conn) return;
      this.#conn = null;
      this.#clearBeat();
      this.subjects.detach();
      this.#show("reconnecting");
      this.#armOff();
      this.#retryLater(run);
    });
  }

  /** A beat from the background worker: the tab is live again when it had gone quiet. */
  #beat(): void {
    if (!this.#conn) return;
    const quiet = this.#shown === "off";
    this.#armBeat();
    if (!quiet) return;
    this.#show("live");
    invalidateAll(this.#deps.queryClient);
  }

  #armBeat(): void {
    this.#clearBeat();
    this.#beatTimer = setTimeout(() => {
      const conn = this.#conn;
      if (!conn) return;
      this.#show("off");
      void conn.check().catch(() => conn.close());
    }, BEAT_MISSING_AFTER_MS);
  }

  #clearBeat(): void {
    if (this.#beatTimer) clearTimeout(this.#beatTimer);
    this.#beatTimer = null;
  }

  #retryLater(run: number): void {
    const base = Math.min(FIRST_RETRY_MS * 2 ** this.#failures, MAX_RETRY_MS);
    const wait = Math.round(base * (1 - RETRY_JITTER + 2 * RETRY_JITTER * Math.random()));
    this.#failures++;
    this.#retry = setTimeout(() => void this.#attempt(run), wait);
  }

  #halt(): void {
    this.#clearTimers();
    this.#show("off");
  }

  /** Shows `state`; a resumed tab keeps showing its last state until its connect settles. */
  #show(state: LiveState): void {
    this.#shown = state;
    this.#deps.onState(state);
  }

  #armOff(): void {
    this.#off ??= setTimeout(() => this.#show("off"), OFF_AFTER_MS);
  }

  #clearTimers(): void {
    this.#clearBeat();
    if (this.#retry) clearTimeout(this.#retry);
    if (this.#off) clearTimeout(this.#off);
    this.#retry = null;
    this.#off = null;
  }
}

/** Keeps one live connection while the tab is visible and the session holds; queries refetch on focus only while not live. */
export function LiveProvider({
  connect = natsConnect,
  children,
}: {
  connect?: Connect;
  children: ReactNode;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const locked = useSessionLocked();
  const [state, setState] = useState<LiveState>("reconnecting");
  const live = useRef(false);
  const deps = useRef({ client, connect });
  useEffect(() => {
    deps.current = { client, connect };
  });

  const [session] = useState(() => {
    const defaults = queryClient.getDefaultOptions();
    queryClient.setDefaultOptions({
      ...defaults,
      queries: { ...defaults.queries, refetchOnWindowFocus: () => !live.current },
    });
    return new LiveSession({
      client: () => deps.current.client,
      connect: () => deps.current.connect,
      queryClient,
      onState: (next) => {
        live.current = next === "live";
        setState(next);
      },
    });
  });

  useEffect(() => {
    if (locked) return;
    const follow = () => {
      if (document.visibilityState === "visible") session.start();
      else session.stop();
    };
    follow();
    document.addEventListener("visibilitychange", follow);
    return () => {
      document.removeEventListener("visibilitychange", follow);
      session.stop();
      live.current = false;
    };
  }, [session, locked]);

  const subscribe = useCallback<Live["subscribe"]>(
    (subject, handler) => session.subjects.add(subject, handler),
    [session],
  );
  const value = useMemo<Live>(() => ({ state, subscribe }), [state, subscribe]);
  return <LiveContext value={value}>{children}</LiveContext>;
}

/** The tab's live state and the way to follow a subject. */
export function useLive(): Live {
  return useContext(LiveContext);
}
