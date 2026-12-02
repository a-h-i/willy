import { type ComponentProps, createContext, type ReactNode, useContext, useId } from "react";

interface FieldIds {
  id: string;
  describedBy?: string;
  invalid: boolean;
}

const FieldContext = createContext<FieldIds | null>(null);

/** A label above one control, with help and an error below it, tied to the control by id. */
export function Field({
  label,
  help,
  error,
  children,
}: {
  label: string;
  help?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const describedBy = [help && helpId, error && errorId].filter(Boolean).join(" ") || undefined;
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={id} className="text-label text-ink">
        {label}
      </label>
      <FieldContext value={{ id, describedBy, invalid: Boolean(error) }}>{children}</FieldContext>
      {help && (
        <p id={helpId} className="m-0 text-caption text-ink-muted">
          {help}
        </p>
      )}
      {error && (
        <p id={errorId} className="m-0 text-caption text-danger-text">
          {error}
        </p>
      )}
    </div>
  );
}

/** A 40px pill input on `sunken`, ringed in `line-strong`; takes its id and description from its `Field`. */
export function TextInput({ className, ...props }: ComponentProps<"input">) {
  const field = useContext(FieldContext);
  const classes =
    "h-10 w-full min-w-0 rounded-pill border-0 bg-sunken px-4 text-body text-ink inset-ring inset-ring-line-strong outline-none placeholder:text-ink-muted";
  return (
    <input
      id={field?.id}
      aria-describedby={field?.describedBy}
      aria-invalid={field?.invalid ? true : undefined}
      className={className ? `${classes} ${className}` : classes}
      {...props}
    />
  );
}
