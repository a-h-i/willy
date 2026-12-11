import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import type { LeadCard, LeadCardPage, UserStatus } from "@willy/shared";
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
import { useSessionLocked } from "../auth/use-auth";
import { useClient } from "../client-context";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { EMPTY_DRAFT, type MoveDetails, MoveDialog, type MoveDraft } from "./move-dialog";
import { findCard, type ListName, listFor, type ShownMove } from "./optimistic";
import { type Notice, UndoToasts } from "./undo-toast";
import { LEAD_KEYS } from "./use-lead-lists";

export const UNDO_MS = 6000;

/** How long a confirmed move stays shown over reads cached before it. */
const CONFIRMED_SHOWN_MS = 5 * 60_000;

export type MovableLead = Pick<LeadCard, "companyId" | "name" | "status" | "prospect" | "pitched">;

interface StatusChange {
  requestMove(lead: MovableLead, to: UserStatus): void;
  pending: { companyId: string; to: UserStatus } | null;
  sending: boolean;
  moves: readonly ShownMove[];
}

interface Move extends MoveDetails {
  id: number;
  lead: MovableLead;
  to: UserStatus;
  fromList: ListName | null;
}

const ASKS: ReadonlySet<UserStatus> = new Set([
  "contacted",
  "won",
  "disqualified",
  "do_not_contact",
]);

const StatusChangeContext = createContext<StatusChange | null>(null);

/** Moves through the provider: the dialog, the shown moves, the held write and its undo toast. */
export function useStatusChange(): StatusChange {
  const value = useContext(StatusChangeContext);
  if (!value) throw new Error("useStatusChange needs a StatusChangeProvider");
  return value;
}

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
  const [resetting, setResetting] = useState<MovableLead | null>(null);
  const resetConfirmed = useRef(false);
  const [draft, setDraft] = useState<MoveDraft>(EMPTY_DRAFT);
  const [held, setHeld] = useState<Move | null>(null);
  const locked = useSessionLocked();
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const [moves, setMoves] = useState<readonly ShownMove[]>([]);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [sending, setSending] = useState(0);
  const heldRef = useRef<Move | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  const nextId = useRef(0);

  const listShowing = useCallback(
    (lead: MovableLead): ListName | null => {
      const shown = queryClient
        .getQueryCache()
        .findAll({ queryKey: LEAD_KEYS.all })
        .find(
          (query) =>
            query.queryKey[1] !== "summary" &&
            query.isActive() &&
            findCard({ older: query.state.data as InfiniteData<LeadCardPage> }, lead.companyId),
        );
      return shown ? (shown.queryKey[1] as ListName) : listFor(lead.status);
    },
    [queryClient],
  );

  const show = useCallback(
    (move: Move) => {
      const lists = queryClient
        .getQueriesData<InfiniteData<LeadCardPage>>({ queryKey: LEAD_KEYS.all })
        .filter(([key]) => key[1] !== "summary");
      const card = lists
        .map(([, data]) => data && findCard({ older: data }, move.lead.companyId))
        .find(Boolean);
      const shown: ShownMove = {
        id: move.id,
        companyId: move.lead.companyId,
        from: move.lead.status,
        fromList: move.fromList,
        to: move.to,
        at: new Date().toISOString(),
        card,
        confirmedAt: null,
      };
      const now = Date.now();
      setMoves((ms) => [
        ...ms.filter((m) => m.confirmedAt === null || now - m.confirmedAt < CONFIRMED_SHOWN_MS),
        shown,
      ]);
    },
    [queryClient],
  );

  const forget = useCallback((id: number) => setMoves((ms) => ms.filter((m) => m.id !== id)), []);

  const refresh = useCallback(
    (companyId: string) => {
      void queryClient.invalidateQueries({ queryKey: LEAD_KEYS.all });
      void queryClient.invalidateQueries({ queryKey: ["lead", companyId] });
    },
    [queryClient],
  );

  const post = useCallback(
    async (move: Move) => {
      const { lead, to, services, reason } = move;
      let outcome: "done" | "conflict" | "failed" | "signed_out" = "failed";
      try {
        const res = await client.leads[":companyId"].transitions.$post(
          {
            param: { companyId: lead.companyId },
            json: { to, services, ...(reason && { reason }), expectedFrom: lead.status },
          },
          { init: { keepalive: true } },
        );
        if (res.ok) outcome = "done";
        else if ((res.status as number) === 401) outcome = "signed_out";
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
      if (outcome === "signed_out" && heldRef.current === null) {
        heldRef.current = move;
        setHeld(move);
        return;
      }
      if (outcome === "done") {
        const at = Date.now();
        setMoves((ms) => ms.map((m) => (m.id === move.id ? { ...m, confirmedAt: at } : m)));
      } else {
        forget(move.id);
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
    [client, forget, refresh],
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
    if (lockedRef.current) return;
    const move = release();
    if (move) send(move);
  }, [release, send]);

  const start = useCallback(
    (lead: MovableLead, to: UserStatus, details: MoveDetails) => {
      nextId.current += 1;
      const move: Move = { id: nextId.current, lead, to, fromList: listShowing(lead), ...details };
      show(move);
      focusLead(lead.companyId, move.fromList);
      if (to === "do_not_contact") return send(move);
      heldRef.current = move;
      setHeld(move);
    },
    [show, send, listShowing],
  );

  const requestMove = useCallback(
    (lead: MovableLead, to: UserStatus) => {
      commit();
      if (to === "ready" && !lead.prospect) setResetting(lead);
      else if (ASKS.has(to)) {
        setDraft(EMPTY_DRAFT);
        setAsking({ lead, to });
      } else start(lead, to, { services: [] });
    },
    [commit, start],
  );

  const undo = useCallback(() => {
    const move = release();
    if (!move) return;
    forget(move.id);
    focusLead(move.lead.companyId, move.fromList);
    refresh(move.lead.companyId);
  }, [release, forget, refresh]);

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
    () => ({ requestMove, pending, sending: sending > 0, moves }),
    [requestMove, pending, sending, moves],
  );

  return (
    <StatusChangeContext value={value}>
      {children}
      <MoveDialog
        asking={asking}
        draft={draft}
        onDraft={setDraft}
        onCancel={() => setAsking(null)}
        onConfirm={(details) => {
          if (!asking) return;
          setAsking(null);
          start(asking.lead, asking.to, details);
        }}
      />
      <ConfirmDialog
        title="Re-qualify this lead?"
        description="It moves to ready. Its history is kept."
        confirmLabel="Re-qualify"
        open={resetting !== null}
        onOpenChange={(open) => !open && setResetting(null)}
        onConfirm={() => {
          if (!resetting) return;
          resetConfirmed.current = true;
          start(resetting, "ready", { services: [] });
        }}
        onCloseAutoFocus={(e) => {
          if (resetConfirmed.current) e.preventDefault();
          resetConfirmed.current = false;
        }}
      />
      <UndoToasts
        held={held && { id: held.id, name: held.lead.name, to: held.to }}
        duration={UNDO_MS}
        paused={locked}
        onUndo={undo}
        onClose={(id) => heldRef.current?.id === id && commit()}
        notice={notice}
        onNoticeClose={() => setNotice(null)}
      />
    </StatusChangeContext>
  );
}
