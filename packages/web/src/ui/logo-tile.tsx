/** The accent tile with a lowercase "w". */
export function LogoTile({ className }: { className?: string }) {
  const classes =
    "grid size-10 place-items-center rounded-[calc(var(--radius-lg)-var(--space-3))] bg-accent text-body font-bold tracking-[-0.02em] text-on-pastel";
  return (
    <span aria-hidden className={className ? `${classes} ${className}` : classes}>
      w
    </span>
  );
}
