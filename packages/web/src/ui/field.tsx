import {
  type ComponentProps,
  createContext,
  type ReactNode,
  type SubmitEvent,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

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

const PILL =
  "h-10 w-full min-w-0 rounded-pill border-0 bg-sunken px-4 text-body text-ink inset-ring inset-ring-line-strong outline-none placeholder:text-ink-muted";

function join(base: string, extra?: string) {
  return extra ? `${base} ${extra}` : base;
}

/** The id, description and invalid state a control takes from its `Field`. */
function useControlProps() {
  const field = useContext(FieldContext);
  return {
    id: field?.id,
    "aria-describedby": field?.describedBy,
    "aria-invalid": field?.invalid ? (true as const) : undefined,
  };
}

/** A 40px pill input on `sunken`, ringed in `line-strong`; takes its id and description from its `Field`. */
export function TextInput({ className, ...props }: ComponentProps<"input">) {
  return <input {...useControlProps()} className={join(PILL, className)} {...props} />;
}

/** A pill input for numbers. */
export function NumberInput({ className, ...props }: ComponentProps<"input">) {
  return (
    <input
      type="number"
      inputMode="decimal"
      {...useControlProps()}
      className={join(PILL, className)}
      {...props}
    />
  );
}

/** A native select in the pill shape. */
export function Select({ className, ...props }: ComponentProps<"select">) {
  return <select {...useControlProps()} className={join(PILL, className)} {...props} />;
}

/** A `sunken` block ringed in `line-strong`; its corners follow `--field-radius` from the container. */
export function Textarea({
  mono,
  className,
  ...props
}: ComponentProps<"textarea"> & { mono?: boolean }) {
  const classes = `min-h-24 w-full min-w-0 resize-y rounded-[var(--field-radius,var(--radius-md))] border-0 bg-sunken px-4 py-2.5 text-body text-ink inset-ring inset-ring-line-strong outline-none placeholder:text-ink-muted ${mono ? "font-mono" : ""}`;
  return <textarea {...useControlProps()} className={join(classes, className)} {...props} />;
}

/** A form-level error list in a live region; a new `attempt` announces the same lines again. */
export function FormErrors({ lines, attempt = 0 }: { lines: string[]; attempt?: number }) {
  return (
    <div role="alert" className="flex flex-col gap-1 text-caption text-danger-text empty:hidden">
      {lines.map((line) => (
        <p key={`${attempt}:${line}`} className="m-0">
          {line}
        </p>
      ))}
    </div>
  );
}

/** The buttons of a form, then a caption line with the result of a save. */
export function FormActions({ children, status }: { children: ReactNode; status?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      {children}
      <p role="status" className="m-0 text-caption text-ink-muted">
        {status}
      </p>
    </div>
  );
}

/** Fields in two columns, one column when the form is under 560px wide. */
export function FieldGrid({ children }: { children: ReactNode }) {
  return (
    <div className="@container">
      <div className="grid grid-cols-2 gap-x-4 gap-y-4 @max-[560px]:grid-cols-1">{children}</div>
    </div>
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | undefined)?.then === "function";
}

/** A one-column form, 560px wide at most; after a submit, and again once an async submit settles, it focuses the first invalid field. */
export function Form({
  onSubmit,
  className,
  ...props
}: Omit<ComponentProps<"form">, "onSubmit"> & {
  onSubmit?: (event: SubmitEvent<HTMLFormElement>) => unknown;
}) {
  const ref = useRef<HTMLFormElement>(null);
  const [submits, setSubmits] = useState(0);
  useEffect(() => {
    if (submits > 0) ref.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [submits]);
  return (
    <form
      ref={ref}
      noValidate
      onSubmit={(event) => {
        const result = onSubmit?.(event);
        setSubmits((n) => n + 1);
        if (isThenable(result)) {
          void Promise.resolve(result)
            .finally(() => setSubmits((n) => n + 1))
            .catch(() => {});
        }
      }}
      className={join("flex max-w-[560px] flex-col gap-4", className)}
      {...props}
    />
  );
}
