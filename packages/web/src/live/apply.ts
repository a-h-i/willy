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
  ["http-tools"],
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
    case LIVE.workers:
      return { kind: "workers", key: ["workers"] };
    case LIVE.sources:
      return { kind: "sources", key: ["sources"] };
    case LIVE.settings:
      return { kind: "settings", key: ["settings"] };
    case LIVE.queue:
      return { kind: "queue", key: ["queue"] };
    case LIVE.pipelines:
      return { kind: "pipelines", key: ["pipelines"] };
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

const atOf = (item: LogItem) => Date.parse(item.at);

/** The page a new item belongs on: the first whose oldest item is not newer; the last page when nothing more is unloaded; none otherwise. */
function pageFor(pages: LogPage[], item: LogItem): number {
  const at = atOf(item);
  const index = pages.findIndex((page) => {
    const oldest = page.items.at(-1);
    return oldest !== undefined && atOf(oldest) <= at;
  });
  if (index >= 0) return index;
  const last = pages.length - 1;
  return pages[last]?.nextCursor === null ? last : -1;
}

/** Applies a log payload to the loaded pages: loaded items replaced by id, removed ones dropped, new ones put in time order on the page they fall in, and ones older than the loaded pages ignored while more pages exist. */
function mergeLog(have: InfiniteData<LogPage>, payload: LiveLogPayload): InfiniteData<LogPage> {
  const incoming = new Map(payload.items.map((item) => [idOf(item), item]));
  const removed = new Set(payload.removed);
  const loaded = new Set<string>();
  const pages = have.pages.map((page) => ({
    ...page,
    entryCount: payload.entryCount,
    items: page.items
      .filter((item) => !removed.has(idOf(item)))
      .map((item) => {
        loaded.add(idOf(item));
        return incoming.get(idOf(item)) ?? item;
      }),
  }));
  for (const item of payload.items) {
    if (loaded.has(idOf(item)) || removed.has(idOf(item))) continue;
    const index = pageFor(pages, item);
    const page = pages[index];
    if (page)
      pages[index] = { ...page, items: [...page.items, item].sort((a, b) => atOf(b) - atOf(a)) };
  }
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
  if (target.kind === "pipelines") {
    invalidateThrottled(queryClient, ["pipelines"]);
    invalidateThrottled(queryClient, ["runs"]);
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
  const stale = stored !== undefined && Date.parse(envelope.asOf) < Date.parse(stored);
  if (stale && target.kind !== "leadLog") return;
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
