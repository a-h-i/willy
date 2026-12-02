import { type InfiniteData, type QueryKey, useQueryClient } from "@tanstack/react-query";
import type { LeadCard, LeadCardPage, LeadDetail, LeadSummary, UserStatus } from "@willy/shared";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useClient } from "../client-context";
import { type MoveDetails, MoveDialog } from "./move-dialog";
import {
  applyCounts,
  findCard,
  type LeadListsCache,
  type ListName,
  listFor,
  moveCard,
  moveLifecycle,
} from "./optimistic";
import { type Notice, UndoToasts } from "./undo-toast";
import { LEAD_KEYS } from "./use-lead-lists";

export const UNDO_MS = 6000;

export type MovableLead = Pick<
  LeadCard,
  "companyId" | "name" | "status" | "topService" | "pitched"
>;

interface StatusChange {
  requestMove(lead: MovableLead, to: UserStatus): void;
  pending: { companyId: string; to: UserStatus } | null;
  sending: boolean;
}

type Snapshot = [QueryKey, unknown][];

interface Move extends MoveDetails {
  id: number;
  lead: MovableLead;
  to: UserStatus;
  snapshot: Snapshot;
}

const ASKS: ReadonlySet<UserStatus> = new Set([
  "contacted",
  "won",
  "disqualified",
  "do_not_contact",
]);

const StatusChangeContext = createContext<StatusChange | null>(null);

/** Moves through the provider: the dialog, the optimistic patch, the held write and its undo toast. */
export function useStatusChange(): StatusChange {
  const value = useContext(StatusChangeContext);
  if (!value) throw new Error("useStatusChange needs a StatusChangeProvider");
  return value;
}

type ListsData = InfiniteData<LeadCardPage>;

/** Focuses a moved lead's control once the lists have rendered, else the heading of the list it left. */
function focusLead(companyId: string, left: ListName | null) {
  setTimeout(() => {
    const control = document.querySelector<HTMLElement>(`[data-move-focus="${companyId}"]`);
    const heading = left && document.querySelector<HTMLElement>(`[data-list-heading="${left}"]`);
    (control ?? heading)?.focus();
  }, 0);
}

/** Asks, shows and holds lead moves; a held move is sent when its toast closes or the page is hidden. */
export function StatusChangeProvider({ children }: { children: ReactNode }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState<{ lead: MovableLead; to: UserStatus } | null>(null);
  const [held, setHeld] = useState<Move | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [sending, setSending] = useState(0);
  const heldRef = useRef<Move | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const nextId = useRef(0);

  const patch = useCallback(
    (lead: MovableLead, to: UserStatus): Snapshot => {
      void queryClient.cancelQueries({ queryKey: LEAD_KEYS.all }, { revert: false });
      void queryClient.cancelQueries({ queryKey: ["lead", lead.companyId] }, { revert: false });
      const snapshot: Snapshot = [
        ...queryClient.getQueriesData({ queryKey: LEAD_KEYS.all }),
        ...queryClient.getQueriesData({ queryKey: ["lead", lead.companyId], exact: true }),
      ];
      const at = new Date().toISOString();
      const target = listFor(to);
      const read = (key: QueryKey) => queryClient.getQueryData<ListsData>(key);
      const searches = new Set(
        snapshot
          .filter(([key]) => key[0] === "leads" && key[1] !== "summary")
          .map(([key]) => key[2]),
      );
      for (const q of searches) {
        if (typeof q !== "string") continue;
        const front: LeadListsCache = {
          ready: read(LEAD_KEYS.ready(q)),
          contacted: read(LEAD_KEYS.contacted(q)),
          inTalks: read(LEAD_KEYS.inTalks(q)),
        };
        const olders = snapshot.filter(([key, data]) => key[1] === "older" && key[2] === q && data);
        const from: ListName =
          (["ready", "contacted", "inTalks"] as const).find((name) =>
            front[name]?.pages.some((p) => p.items.some((c) => c.companyId === lead.companyId)),
          ) ?? "older";
        const card =
          findCard(front, lead.companyId) ??
          olders
            .map(([, data]) => findCard({ older: data as ListsData }, lead.companyId))
            .find(Boolean);
        if (!card) continue;
        const moved = moveCard(front, card, to, at);
        queryClient.setQueryData(LEAD_KEYS.ready(q), moved.ready);
        queryClient.setQueryData(LEAD_KEYS.contacted(q), moved.contacted);
        queryClient.setQueryData(LEAD_KEYS.inTalks(q), moved.inTalks);
        for (const [key, data] of olders) {
          queryClient.setQueryData(key, moveCard({ older: data as ListsData }, card, to, at).older);
        }
        for (const [key] of snapshot) {
          if (key[1] !== "summary" || key[2] !== q) continue;
          queryClient.setQueryData<LeadSummary>(key, (d) => (d ? applyCounts(d, from, target) : d));
        }
      }
      queryClient.setQueryData<LeadDetail | null>(["lead", lead.companyId], (d) =>
        d
          ? {
              ...d,
              status: to,
              statusAt: at,
              probablyCold: false,
              lifecycle: moveLifecycle(d.lifecycle, to),
            }
          : d,
      );
      return snapshot;
    },
    [queryClient],
  );

  const restore = useCallback(
    (snapshot: Snapshot) => {
      for (const [key, data] of snapshot) queryClient.setQueryData(key, data);
    },
    [queryClient],
  );

  const refresh = useCallback(
    (companyId: string) => {
      const refetchType = heldRef.current ? "none" : "active";
      void queryClient.invalidateQueries({ queryKey: LEAD_KEYS.all, refetchType });
      void queryClient.invalidateQueries({ queryKey: ["lead", companyId], refetchType });
    },
    [queryClient],
  );

  const post = useCallback(
    async (move: Move) => {
      const { lead, to, services, reason } = move;
      let outcome: "done" | "conflict" | "failed" = "failed";
      try {
        const res = await client.leads[":companyId"].transitions.$post(
          {
            param: { companyId: lead.companyId },
            json: { to, services, ...(reason && { reason }), expectedFrom: lead.status },
          },
          { init: { keepalive: true } },
        );
        if (res.ok) outcome = "done";
        else if (res.status === 409) {
          const body = (await res.json()) as { error: string };
          outcome =
            body.error === "no_change"
              ? "done"
              : body.error === "status_conflict"
                ? "conflict"
                : "failed";
        }
      } catch {
        outcome = "failed";
      }
      if (outcome !== "done") {
        restore(move.snapshot);
        const later = heldRef.current;
        if (later) later.snapshot = patch(later.lead, later.to);
        setNotice({
          id: move.id,
          text:
            outcome === "conflict"
              ? `${lead.name} changed elsewhere; nothing was moved.`
              : `Could not move ${lead.name}.`,
        });
      }
      refresh(lead.companyId);
    },
    [client, patch, restore, refresh],
  );

  const send = useCallback(
    (move: Move) => {
      setSending((n) => n + 1);
      chain.current = chain.current
        .then(() => post(move))
        .catch(() => {})
        .finally(() => setSending((n) => n - 1));
    },
    [post],
  );

  const release = useCallback(() => {
    const move = heldRef.current;
    heldRef.current = null;
    setHeld(null);
    return move;
  }, []);

  const commit = useCallback(() => {
    const move = release();
    if (move) send(move);
  }, [release, send]);

  const start = useCallback(
    (lead: MovableLead, to: UserStatus, details: MoveDetails) => {
      nextId.current += 1;
      const move: Move = { id: nextId.current, lead, to, ...details, snapshot: patch(lead, to) };
      focusLead(lead.companyId, listFor(lead.status));
      if (to === "do_not_contact") return send(move);
      heldRef.current = move;
      setHeld(move);
    },
    [patch, send],
  );

  const requestMove = useCallback(
    (lead: MovableLead, to: UserStatus) => {
      commit();
      if (ASKS.has(to)) setAsking({ lead, to });
      else start(lead, to, { services: [] });
    },
    [commit, start],
  );

  const undo = useCallback(() => {
    const move = release();
    if (!move) return;
    restore(move.snapshot);
    focusLead(move.lead.companyId, listFor(move.lead.status));
    refresh(move.lead.companyId);
  }, [release, restore, refresh]);

  useEffect(() => {
    const onHidden = () => document.visibilityState === "hidden" && commit();
    const onPageHide = () => commit();
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", onPageHide);
    };
  }, [commit]);

  const pending = useMemo(
    () => (held ? { companyId: held.lead.companyId, to: held.to } : null),
    [held],
  );
  const value = useMemo(
    () => ({ requestMove, pending, sending: sending > 0 }),
    [requestMove, pending, sending],
  );

  return (
    <StatusChangeContext.Provider value={value}>
      {children}
      <MoveDialog
        asking={asking}
        onCancel={() => setAsking(null)}
        onConfirm={(details) => {
          if (!asking) return;
          setAsking(null);
          start(asking.lead, asking.to, details);
        }}
      />
      <UndoToasts
        held={held && { id: held.id, name: held.lead.name, to: held.to }}
        duration={UNDO_MS}
        onUndo={undo}
        onClose={(id) => heldRef.current?.id === id && commit()}
        notice={notice}
        onNoticeClose={() => setNotice(null)}
      />
    </StatusChangeContext.Provider>
  );
}
