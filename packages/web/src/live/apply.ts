import {
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type IssuePage,
  LIVE,
  LIVE_SCHEMAS,
  type LiveKind,
  type LiveLogPayload,
  type LogItem,
  type LogPage,
  liveEnvelope,
} from "@willy/shared";
import { useContext, useEffect, useRef } from "react";
import { setAsOf, storedAsOf } from "./as-of";
import { removeFromBoard } from "./board";
import { LiveContext } from "./subscriptions";
import { invalidateThrottled } from "./throttle";

const SETTINGS_KEYS: QueryKey[] = [
  ["settings"],
  ["services"],
  ["blocklist"],
  ["sources"],
  ["whoWeAre"],
  ["profiles"],
  ["industries"],
];

interface Target {
  kind: LiveKind;
  key: QueryKey;
}

function targetOf(subject: string): Target | null {
  const lead = /^willy\.lead\.([^.]+)(\.log)?$/.exec(subject);
  if (lead) {
    return lead[2]
      ? { kind: "leadLog", key: ["lead", lead[1], "log"] }
      : { kind: "lead", key: ["lead", lead[1]] };
  }
  const issues = /^willy\.issues\.(open|resolved)$/.exec(subject);
  if (issues) return { kind: "issues", key: ["issues", issues[1]] };
  switch (subject) {
    case LIVE.queue:
      return { kind: "queue", key: ["pipelines", "queue"] };
    case LIVE.pipelines:
      return { kind: "pipelines", key: ["pipelines"] };
    case LIVE.workers:
      return { kind: "workers", key: ["workers"] };
    case LIVE.sources:
      return { kind: "sources", key: ["sources"] };
    case LIVE.settings:
      return { kind: "settings", key: ["settings"] };
    default:
      return null;
  }
}

const decoder = new TextDecoder();

function parse(kind: LiveKind, body: Uint8Array) {
  try {
    const json = JSON.parse(decoder.decode(body));
    const parsed = liveEnvelope(LIVE_SCHEMAS[kind]).safeParse(json);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const idOf = (item: LogItem) => (item.kind === "entry" ? item.entry.id : item.transition.id);

/** Applies a log payload to the loaded pages: loaded items replaced by id, removed ones dropped, new ones newer than the newest loaded put on top of page one. */
function mergeLog(have: InfiniteData<LogPage>, payload: LiveLogPayload): InfiniteData<LogPage> {
  const incoming = new Map(payload.items.map((item) => [idOf(item), item]));
  const removed = new Set(payload.removed);
  const loaded = new Set<string>();
  let newest = Number.NEGATIVE_INFINITY;
  const pages = have.pages.map((page) => ({
    ...page,
    entryCount: payload.entryCount,
    items: page.items
      .filter((item) => !removed.has(idOf(item)))
      .map((item) => {
        loaded.add(idOf(item));
        newest = Math.max(newest, Date.parse(item.at));
        return incoming.get(idOf(item)) ?? item;
      }),
  }));
  const fresh = payload.items
    .filter((item) => !loaded.has(idOf(item)) && !removed.has(idOf(item)))
    .filter((item) => Date.parse(item.at) >= newest)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (pages[0]) pages[0] = { ...pages[0], items: [...fresh, ...pages[0].items] };
  return { ...have, pages };
}

/** Marks the lead's other queries (contacts, drafts) stale; the log has its own subject. */
function refreshSiblings(queryClient: QueryClient, id: string): void {
  for (const query of queryClient.getQueryCache().findAll({ queryKey: ["lead", id] })) {
    if (query.queryKey.length > 2 && query.queryKey[2] !== "log") {
      invalidateThrottled(queryClient, query.queryKey, { exact: true });
    }
  }
}

/** Refetches what the message was meant to carry. */
function refetch(queryClient: QueryClient, { kind, key }: Target): void {
  invalidateThrottled(queryClient, key, { exact: true });
  if (kind === "lead") refreshSiblings(queryClient, key[1] as string);
}

function dropLead(queryClient: QueryClient, id: string): void {
  queryClient.setQueryData(["lead", id], null);
  queryClient.removeQueries({
    queryKey: ["lead", id],
    predicate: (query) => query.queryKey.length > 2,
  });
  removeFromBoard(queryClient, id);
}

function write(queryClient: QueryClient, target: Target, data: unknown): boolean {
  const { kind, key } = target;
  switch (kind) {
    case "leadLog": {
      const have = queryClient.getQueryData<InfiniteData<LogPage>>(key);
      if (!have) return false;
      queryClient.setQueryData(key, mergeLog(have, data as LiveLogPayload));
      return true;
    }
    case "issues": {
      const have = queryClient.getQueryData<InfiniteData<IssuePage>>(key);
      if (!have) return false;
      if (have.pages.length !== 1) {
        invalidateThrottled(queryClient, key, { exact: true });
        return true;
      }
      queryClient.setQueryData(key, { ...have, pages: [data as IssuePage] });
      return true;
    }
    default:
      queryClient.setQueryData(key, data);
      return true;
  }
}

/** Applies one message of `subject` to the query cache: newer data replaces the cached data, anything else makes the query refetch. */
export function applyPayload(queryClient: QueryClient, subject: string, body: Uint8Array): void {
  const target = targetOf(subject);
  if (!target) return;
  if (target.kind === "settings") {
    for (const queryKey of SETTINGS_KEYS) {
      void queryClient.invalidateQueries({ queryKey, refetchType: "none" });
    }
    return;
  }
  const envelope = parse(target.kind, body);
  if (envelope?.deleted && target.kind === "lead") {
    dropLead(queryClient, target.key[1] as string);
    return;
  }
  if (!envelope || envelope.data === null) {
    refetch(queryClient, target);
    return;
  }
  const stored = storedAsOf(queryClient, target.key);
  if (stored !== undefined && Date.parse(envelope.asOf) < Date.parse(stored)) return;
  if (!write(queryClient, target, envelope.data)) return;
  setAsOf(queryClient, target.key, envelope.asOf);
  if (target.kind === "lead") refreshSiblings(queryClient, target.key[1] as string);
  if (queryClient.getQueryState(target.key)?.fetchStatus === "fetching") {
    invalidateThrottled(queryClient, target.key, { exact: true });
  }
}

/** Follows `subjects` while mounted and applies each message to the query cache; while `held`, a lead's newest message waits, and every log message (a delta) waits, to be applied in order on release. */
export function useLiveApply(subjects: readonly string[], held = false): void {
  const queryClient = useQueryClient();
  const { subscribe } = useContext(LiveContext);
  const heldNow = useRef(held);
  const waiting = useRef(new Map<string, Uint8Array[]>());
  const list = subjects.join(" ");

  useEffect(() => {
    const offs = list.split(" ").map((subject) =>
      subscribe(subject, (body) => {
        if (!heldNow.current) applyPayload(queryClient, subject, body);
        else {
          const kept =
            targetOf(subject)?.kind === "leadLog" ? (waiting.current.get(subject) ?? []) : [];
          waiting.current.set(subject, [...kept, body]);
        }
      }),
    );
    return () => {
      for (const off of offs) off();
    };
  }, [list, subscribe, queryClient]);

  useEffect(() => {
    heldNow.current = held;
    if (held) return;
    const pending = [...waiting.current];
    waiting.current.clear();
    for (const [subject, bodies] of pending) {
      for (const body of bodies) applyPayload(queryClient, subject, body);
    }
  }, [held, queryClient]);
}

/** Marks the Settings and Offer queries stale when a settings message arrives. */
export function useLiveSettings(): void {
  useLiveApply([LIVE.settings]);
}
