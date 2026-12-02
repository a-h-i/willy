import * as RadixTooltip from "@radix-ui/react-tooltip";
import { createContext, type ReactElement, type ReactNode, useContext } from "react";

const Provided = createContext(false);

/** Shares one hover delay across its tooltips, so moving between neighbours shows them at once. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <RadixTooltip.Provider delayDuration={300}>
      <Provided.Provider value={true}>{children}</Provided.Provider>
    </RadixTooltip.Provider>
  );
}

/** Names its trigger on hover and keyboard focus; brings its own provider when none is above it. */
export function Tooltip({
  label,
  side = "top",
  children,
}: {
  label: string;
  side?: "top" | "right" | "bottom" | "left";
  children: ReactElement;
}) {
  const tooltip = (
    <RadixTooltip.Root>
      <RadixTooltip.Trigger asChild>{children}</RadixTooltip.Trigger>
      <RadixTooltip.Portal>
        <RadixTooltip.Content
          side={side}
          sideOffset={8}
          className="z-30 rounded-sm bg-overlay px-3 py-1 text-caption text-ink shadow-float"
        >
          {label}
        </RadixTooltip.Content>
      </RadixTooltip.Portal>
    </RadixTooltip.Root>
  );
  return useContext(Provided) ? tooltip : <TooltipProvider>{tooltip}</TooltipProvider>;
}
