/** A service's name as a small pill. */
export function ServicePill({ name }: { name: string }) {
  return (
    <span className="inline-flex h-6 items-center rounded-pill bg-sunken px-3 text-caption font-semibold">
      {name}
    </span>
  );
}
