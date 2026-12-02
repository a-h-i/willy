import type { HTMLAttributes } from "react";

/** A raised card with `radius-lg` corners and `space-6` padding. */
export function Card({ className, ...props }: HTMLAttributes<HTMLElement>) {
  const classes = "rounded-lg bg-raised p-6 shadow-raised";
  return <section className={className ? `${classes} ${className}` : classes} {...props} />;
}
