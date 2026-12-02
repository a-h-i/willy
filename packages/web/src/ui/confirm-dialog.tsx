import { Button } from "./button";
import { Dialog, DialogClose } from "./dialog";

/** A dialog that asks before an action; `onConfirm` runs only from the confirm button. */
export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  danger,
  open,
  onOpenChange,
  onConfirm,
  onCloseAutoFocus,
}: {
  title: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return (
    <Dialog
      title={title}
      description={description}
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      <div className="flex flex-wrap justify-end gap-2">
        <DialogClose asChild>
          <Button>Cancel</Button>
        </DialogClose>
        <Button
          variant={danger ? "danger" : "primary"}
          onClick={() => {
            onConfirm();
            onOpenChange(false);
          }}
        >
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
