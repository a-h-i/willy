/** The probably-cold flag: an amber dashed outline, never a fill. */
export function ProbablyColdFlag() {
  return (
    <span className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-pill border border-dashed border-flag-probably-cold px-3 text-caption font-semibold text-flag-probably-cold">
      probably cold
    </span>
  );
}
