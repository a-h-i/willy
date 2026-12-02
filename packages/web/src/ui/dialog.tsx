import * as RadixDialog from "@radix-ui/react-dialog";
import { type ReactElement, type ReactNode, useState } from "react";
import { useSessionLocked } from "../auth/use-auth";

/** Closes the surrounding dialog; wrap a Button with it. */
export const DialogClose = RadixDialog.Close;

/** A modal dialog with a required title; `trigger` opens it when uncontrolled. */
export function Dialog({
  title,
  description,
  trigger,
  open,
  onOpenChange,
  onCloseAutoFocus,
  dismissible = true,
  children,
}: {
  title: string;
  description?: ReactNode;
  trigger?: ReactElement;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** False: only a control inside closes it, not Escape or a click outside. */
  dismissible?: boolean;
  children: ReactNode;
}) {
  const describedBy = description ? {} : { "aria-describedby": undefined };
  const locked = useSessionLocked();
  const [opened, setOpened] = useState(false);
  const shown = (open ?? opened) && !locked;
  const change = (next: boolean) => {
    if (open === undefined) setOpened(next);
    onOpenChange?.(next);
  };
  return (
    <RadixDialog.Root open={shown} onOpenChange={change}>
      {trigger && <RadixDialog.Trigger asChild>{trigger}</RadixDialog.Trigger>}
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-20 bg-sunken/70" />
        <RadixDialog.Content
          {...describedBy}
          onCloseAutoFocus={onCloseAutoFocus}
          onEscapeKeyDown={dismissible ? undefined : (e) => e.preventDefault()}
          onInteractOutside={dismissible ? undefined : (e) => e.preventDefault()}
          className="fixed top-1/2 left-1/2 z-20 flex max-h-[calc(100dvh-2*var(--space-4))] w-[min(480px,calc(100vw-2*var(--space-4)))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto rounded-lg bg-overlay p-6 text-ink shadow-float"
        >
          <RadixDialog.Title className="m-0 text-heading">{title}</RadixDialog.Title>
          {description && (
            <RadixDialog.Description className="m-0 text-ink-muted">
              {description}
            </RadixDialog.Description>
          )}
          {children}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
