import * as RadixMenu from "@radix-ui/react-dropdown-menu";
import type { UserStatus } from "@willy/shared";
import { type ReactElement, useRef, useState } from "react";
import { useSessionLocked } from "../auth/use-auth";
import { STATUS_WORDS } from "../ui/status-chip";
import { type MovableLead, useStatusChange } from "./status-change";

const ORDER: UserStatus[] = [
  "ready",
  "contacted",
  "replied",
  "talking",
  "won",
  "lost",
  "cold",
  "disqualified",
];

const ITEM =
  "flex h-8 cursor-pointer items-center rounded-sm px-3 text-label outline-none data-[highlighted]:bg-raised";

/** A lead's status menu: every state but the current one and any in `omit`, do not contact last and set apart. */
export function StatusMenu({
  lead,
  trigger,
  omit = [],
}: {
  lead: MovableLead;
  trigger: ReactElement;
  omit?: UserStatus[];
}) {
  const { requestMove } = useStatusChange();
  const locked = useSessionLocked();
  const [open, setOpen] = useState(false);
  const chosen = useRef(false);
  const choose = (to: UserStatus) => {
    chosen.current = true;
    requestMove(lead, to);
  };
  const targets = ORDER.filter(
    (s) => !omit.includes(s) && (s !== lead.status || s === "contacted"),
  );
  return (
    <RadixMenu.Root open={open && !locked} onOpenChange={setOpen}>
      <RadixMenu.Trigger asChild>{trigger}</RadixMenu.Trigger>
      <RadixMenu.Portal>
        <RadixMenu.Content
          align="start"
          sideOffset={4}
          onCloseAutoFocus={(e) => {
            if (chosen.current) e.preventDefault();
            chosen.current = false;
          }}
          className="z-10 flex min-w-44 flex-col gap-0.5 rounded-md bg-overlay p-1 text-ink shadow-float"
        >
          {targets.map((s) => (
            <RadixMenu.Item key={s} className={ITEM} onSelect={() => choose(s)}>
              {s === lead.status ? `${STATUS_WORDS[s]} again` : STATUS_WORDS[s]}
            </RadixMenu.Item>
          ))}
          {lead.status !== "do_not_contact" && (
            <>
              <RadixMenu.Separator className="my-1 h-px bg-line" />
              <RadixMenu.Item
                className={`${ITEM} text-danger-text`}
                onSelect={() => choose("do_not_contact")}
              >
                {STATUS_WORDS.do_not_contact}
              </RadixMenu.Item>
            </>
          )}
        </RadixMenu.Content>
      </RadixMenu.Portal>
    </RadixMenu.Root>
  );
}
