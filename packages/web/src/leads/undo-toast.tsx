import * as RadixToast from "@radix-ui/react-toast";
import type { UserStatus } from "@willy/shared";
import { Button } from "../ui/button";
import { StatusChip } from "../ui/status-chip";

export interface Notice {
  id: number;
  text: string;
}

const TOAST =
  "flex max-w-[calc(100vw-2*var(--space-4))] items-center gap-3 rounded-pill bg-overlay py-2 pr-2 pl-6 text-ink shadow-float";

/** The held move's toast with Undo, closing after `duration` (never while `paused`), and a failure notice that stays until dismissed. */
export function UndoToasts({
  held,
  duration,
  paused,
  onUndo,
  onClose,
  notice,
  onNoticeClose,
}: {
  held: { id: number; name: string; to: UserStatus } | null;
  duration: number;
  paused: boolean;
  onUndo: () => void;
  onClose: (id: number) => void;
  notice: Notice | null;
  onNoticeClose: () => void;
}) {
  return (
    <RadixToast.Provider label="Notifications" duration={duration}>
      {held && (
        <RadixToast.Root
          key={`${held.id}-${paused}`}
          open
          duration={paused ? Number.POSITIVE_INFINITY : duration}
          onOpenChange={(open) => !open && onClose(held.id)}
          className={TOAST}
        >
          <RadixToast.Title className="flex flex-wrap items-center gap-2">
            {held.name} marked <StatusChip status={held.to} />
          </RadixToast.Title>
          <RadixToast.Action altText="Undo the move" asChild>
            <Button variant="pill" size="sm" className="bg-raised" onClick={onUndo}>
              Undo
            </Button>
          </RadixToast.Action>
        </RadixToast.Root>
      )}
      {notice && (
        <RadixToast.Root
          key={`notice-${notice.id}`}
          open
          duration={Number.POSITIVE_INFINITY}
          onOpenChange={(open) => !open && onNoticeClose()}
          className={TOAST}
        >
          <RadixToast.Title>{notice.text}</RadixToast.Title>
          <RadixToast.Close asChild>
            <Button variant="ghost" size="sm">
              Dismiss
            </Button>
          </RadixToast.Close>
        </RadixToast.Root>
      )}
      <RadixToast.Viewport className="fixed bottom-6 left-1/2 z-30 m-0 flex -translate-x-1/2 list-none flex-col items-center gap-2 p-0" />
    </RadixToast.Provider>
  );
}
