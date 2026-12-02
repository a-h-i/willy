import * as RadixSwitch from "@radix-ui/react-switch";
import { useId } from "react";

/** An on/off switch with its label beside it; `accent` when on. */
export function Switch({
  checked,
  onCheckedChange,
  label,
  "aria-label": ariaLabel,
  disabled,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label: string;
  "aria-label"?: string;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <span className="inline-flex items-center gap-3">
      <RadixSwitch.Root
        id={id}
        checked={checked}
        onCheckedChange={onCheckedChange}
        disabled={disabled}
        aria-label={ariaLabel}
        className="relative h-6 w-10 shrink-0 cursor-pointer rounded-pill border-0 bg-overlay p-0 inset-ring inset-ring-line-strong transition-colors duration-160 ease-out data-[state=checked]:bg-accent disabled:cursor-not-allowed disabled:opacity-45"
      >
        <RadixSwitch.Thumb className="block size-4 translate-x-1 rounded-pill bg-ink transition-transform duration-160 ease-out data-[state=checked]:translate-x-5 data-[state=checked]:bg-accent-ink" />
      </RadixSwitch.Root>
      <label htmlFor={id} className="text-label text-ink">
        {label}
      </label>
    </span>
  );
}
