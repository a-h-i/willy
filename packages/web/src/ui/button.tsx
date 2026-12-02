import type { ButtonHTMLAttributes } from "react";

export type ButtonVariant = "default" | "primary" | "pill" | "ghost" | "danger";
export type ButtonSize = "sm" | "icon";

const VARIANTS: Record<ButtonVariant, string> = {
  default: "border-line-strong bg-transparent text-ink hover:bg-overlay",
  primary: "border-accent bg-accent text-accent-ink hover:border-ink",
  pill: "border-overlay bg-overlay text-ink hover:border-line-strong",
  ghost: "border-transparent bg-transparent text-ink-muted hover:text-ink",
  danger: "border-danger-text bg-transparent text-danger-text hover:bg-overlay",
};

const SIZES: Record<ButtonSize | "default", string> = {
  default: "h-9 px-4 text-label",
  sm: "h-7 px-3 text-caption font-semibold",
  icon: "size-9 p-0",
};

/** The classes of a button, for links that look like one. */
export function buttonClass(variant: ButtonVariant = "default", size?: ButtonSize) {
  const sizing = SIZES[size ?? "default"];
  return `inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-pill border font-sans no-underline cursor-pointer transition-colors duration-160 ease-out disabled:cursor-not-allowed disabled:opacity-45 aria-disabled:cursor-not-allowed aria-disabled:opacity-45 ${sizing} ${VARIANTS[variant]}`;
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

/** A pill button; one `primary` per view. */
export function Button({ variant, size, className, type = "button", ...props }: ButtonProps) {
  const classes = buttonClass(variant, size);
  return (
    <button type={type} className={className ? `${classes} ${className}` : classes} {...props} />
  );
}
