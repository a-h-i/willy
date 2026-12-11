import {
  type InfiniteData,
  type Query,
  type QueryClient,
  type QueryKey,
  useQueryClient,
} from "@tanstack/react-query";
import {
  type BoardList,
  boardKeyOf,
  compareBoardKeys,
  isReady,
  type LeadCard,
  type LeadCardPage,
  LIVE,
  type LiveCardsPayload,
  LiveCardsPayloadSchema,
  liveEnvelope,
  type OlderInclude,
  READY_CUTOFF_DEFAULT,
} from "@willy/shared";
import { useCallback, useEffect, useRef } from "react";
import { LEAD_KEYS, type ReadyFilter } from "../leads/lead-keys";
import { setAsOf, storedAsOf } from "./as-of";
import { useLiveSubject } from "./subscriptions";
import { invalidateThrottled } from "./throttle";

type Pages = InfiniteData<LeadCardPage>;

const EnvelopeSchema = liveEnvelope(LiveCardsPayloadSchema);

/** The board list that shows `card` for the given Older includes and Ready cutoff, or null when none does. */
export function listOfCard(
  card: LeadCard,
  include: OlderInclude[],
  cutoff: number,
): BoardList | null {
  if (isReady(card, cutoff)) return "ready";
  switch (card.status) {
    case "contacted":
      return "contacted";
    case "replied":
    case "talking":
      return "inTalks";
    case "won":
    case "lost":
    case "cold":
      return "older";
    case "disqualified":
    case "do_not_contact":
      return include.includes("disqualified") ? "older" : null;
    case "new":
      return include.includes("fitting") ? "older" : null;
    default:
      return null;
  }
}

interface Scope {
  list: BoardList;
  q: string;
  include: OlderInclude[];
  sources: string[];
  cutoff: number;
}

function scopeOf(key: QueryKey): Scope | null {
  const [, list, q, extra, olderCutoff] = key as [string, string, string, unknown, number];
  const base = {
    q,
    include: [] as OlderInclude[],
    sources: [] as string[],
    cutoff: READY_CUTOFF_DEFAULT,
  };
  if (list === "ready") {
    const filter = extra as ReadyFilter;
    return { ...base, list, sources: filter.sources, cutoff: filter.cutoff };
  }
  if (list === "older") {
    return { ...base, list, include: extra as OlderInclude[], cutoff: olderCutoff };
  }
  if (list === "contacted" || list === "inTalks") return { ...base, list };
  return null;
}

const boardQueries = (queryClient: QueryClient): Query[] =>
  queryClient.getQueryCache().findAll({ queryKey: LEAD_KEYS.all });

const invalidateSummary = (queryClient: QueryClient) =>
  invalidateThrottled(queryClient, [...LEAD_KEYS.all, "summary"]);

const items = (data: Pages) => data.pages.flatMap((p) => p.items);

function replaceCards(data: Pages, changed: Map<string, LeadCard>): Pages {
  return {
    ...data,
    pages: data.pages.map((p) => ({
      ...p,
      items: p.items.map((c) => {
        const next = changed.get(c.companyId);
        if (!next) return c;
        return next.status === c.status ? { ...next, readyAt: c.readyAt } : next;
      }),
    })),
  };
}

/** Whether the card's place in `scope`'s list is unchanged, so the loaded copy can simply be replaced. */
function staysPut(scope: Scope, have: LeadCard, card: LeadCard): boolean {
  if (listOfCard(card, scope.include, scope.cutoff) !== scope.list) return false;
  return compareBoardKeys(boardKeyOf(scope.list, have), boardKeyOf(scope.list, card)) === 0;
}

/** Whether an absent card could belong to a page the list has not loaded, or to its loaded ones. */
function worthRefetching(scope: Scope, data: Pages, card: LeadCard): boolean {
  if (listOfCard(card, scope.include, scope.cutoff) !== scope.list) return false;
  const narrowed = scope.q !== "" || scope.sources.length > 0;
  const last = items(data).at(-1);
  if (last) {
    const before = compareBoardKeys(boardKeyOf(scope.list, card), boardKeyOf(scope.list, last)) < 0;
    if (before) return true;
  }
  const fullyLoaded = !data.pages.at(-1)?.nextCursor;
  return fullyLoaded && !narrowed;
}

function applyToList(queryClient: QueryClient, query: Query, cards: LeadCard[], asOf: string) {
  const scope = scopeOf(query.queryKey);
  const data = query.state.data as Pages | undefined;
  if (!scope || !data) return;
  const stored = storedAsOf(queryClient, query.queryKey);
  if (stored !== undefined && Date.parse(asOf) < Date.parse(stored)) return;
  const loaded = new Map(items(data).map((c) => [c.companyId, c]));
  const changed = new Map<string, LeadCard>();
  let refetch = false;
  for (const card of cards) {
    const have = loaded.get(card.companyId);
    if (!have) refetch ||= worthRefetching(scope, data, card);
    else if (staysPut(scope, have, card)) changed.set(card.companyId, card);
    else refetch = true;
  }
  if (changed.size > 0) {
    queryClient.setQueryData<Pages>(query.queryKey, (now) => now && replaceCards(now, changed));
  }
  setAsOf(queryClient, query.queryKey, asOf);
  if (refetch || query.state.fetchStatus === "fetching") {
    invalidateThrottled(queryClient, query.queryKey, { exact: true });
  }
}

/** Drops the company's card from every cached board list. */
export function removeFromBoard(queryClient: QueryClient, companyId: string): void {
  for (const query of boardQueries(queryClient)) {
    const data = query.state.data as Pages | undefined;
    if (!scopeOf(query.queryKey) || !data) continue;
    if (!items(data).some((c) => c.companyId === companyId)) continue;
    queryClient.setQueryData<Pages>(
      query.queryKey,
      (now) =>
        now && {
          ...now,
          pages: now.pages.map((p) => ({
            ...p,
            items: p.items.filter((c) => c.companyId !== companyId),
          })),
        },
    );
  }
  invalidateSummary(queryClient);
}

/** Places the payload's cards in every cached board list by that list's sort key; lists read after `asOf` are left alone. */
export function applyCards(
  queryClient: QueryClient,
  payload: LiveCardsPayload,
  asOf: string,
): void {
  for (const query of boardQueries(queryClient)) {
    applyToList(queryClient, query, payload.cards, asOf);
  }
  for (const companyId of payload.removed) removeFromBoard(queryClient, companyId);
  invalidateSummary(queryClient);
}

interface Queued {
  asOf: string;
  card: LeadCard | null;
}

/** Follows `willy.leads` while the board is mounted; while `held`, payloads wait and the newest per company applies on release. */
export function useLiveBoard(held: boolean): void {
  const queryClient = useQueryClient();
  const heldNow = useRef(held);
  const queue = useRef(new Map<string, Queued>());
  const stale = useRef(false);
  useEffect(() => {
    heldNow.current = held;
  });

  const hold = useCallback((companyId: string, next: Queued) => {
    const have = queue.current.get(companyId);
    if (!have || Date.parse(next.asOf) >= Date.parse(have.asOf)) queue.current.set(companyId, next);
  }, []);

  useLiveSubject(LIVE.leads, (raw) => {
    const parsed = EnvelopeSchema.safeParse(raw);
    if (!parsed.success || parsed.data.data === null) {
      if (heldNow.current) stale.current = true;
      else invalidateThrottled(queryClient, LEAD_KEYS.all);
      return;
    }
    const { asOf, data } = parsed.data;
    if (!heldNow.current) {
      applyCards(queryClient, data, asOf);
      return;
    }
    for (const card of data.cards) hold(card.companyId, { asOf, card });
    for (const companyId of data.removed) hold(companyId, { asOf, card: null });
  });

  useEffect(() => {
    if (held) return;
    if (stale.current) {
      stale.current = false;
      invalidateThrottled(queryClient, LEAD_KEYS.all);
    }
    const waiting = [...queue.current.entries()].sort(
      ([, a], [, b]) => Date.parse(a.asOf) - Date.parse(b.asOf),
    );
    queue.current.clear();
    for (const [companyId, { asOf, card }] of waiting) {
      applyCards(
        queryClient,
        card ? { cards: [card], removed: [] } : { cards: [], removed: [companyId] },
        asOf,
      );
    }
  }, [held, queryClient]);
}
