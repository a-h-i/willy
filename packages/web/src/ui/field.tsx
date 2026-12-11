import { ChevronDown } from "lucide-react";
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
    <div className="flex max-w-[72ch] flex-col gap-2">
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

const PILL_SHELL = "h-10 rounded-pill bg-sunken px-4 inset-ring inset-ring-line-strong";
const PILL = `${PILL_SHELL} min-w-0 border-0 text-body text-ink outline-none placeholder:text-ink-muted`;
const WIDE = "w-full max-w-md";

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
  return <input {...useControlProps()} className={join(`${PILL} ${WIDE}`, className)} {...props} />;
}

/** A pill input for numbers, sized for a few digits. */
export function NumberInput({ className, ...props }: ComponentProps<"input">) {
  return (
    <input
      type="number"
      inputMode="decimal"
      {...useControlProps()}
      className={join(`${PILL} w-32`, className)}
      {...props}
    />
  );
}

/** A native select in the pill shape, with the theme's chevron in place of the browser's arrow. */
export function Select({ className, ...props }: ComponentProps<"select">) {
  return (
    <span className={`relative flex ${WIDE}`}>
      <select
        {...useControlProps()}
        className={join(`${PILL} w-full appearance-none pr-10`, className)}
        {...props}
      />
      <ChevronDown
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-4 size-4 -translate-y-1/2 text-ink-muted"
      />
    </span>
  );
}

/** A `Select` with its label inside the pill. */
export function InlineSelect({
  label,
  className,
  ...props
}: { label: string } & ComponentProps<"select">) {
  return (
    <label
      className={join(
        `${PILL_SHELL} inline-flex w-auto items-center gap-2 has-[:focus-visible]:shadow-focus`,
        className,
      )}
    >
      <span className="text-caption text-ink-muted">{label}</span>
      <select
        {...props}
        className="-mx-2 rounded-pill border-0 bg-transparent px-2 text-label text-ink outline-none focus-visible:shadow-none"
      />
    </label>
  );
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

/** A label above a read-only value that takes the size of the matching input, so toggling to edit moves nothing. */
export function ReadField({
  label,
  block,
  mono,
  children,
}: {
  label: string;
  block?: boolean;
  mono?: boolean;
  children?: ReactNode;
}) {
  const shape = block
    ? "min-h-24 whitespace-pre-wrap break-words rounded-[var(--field-radius,var(--radius-md))] py-2.5"
    : "flex h-10 items-center rounded-pill";
  return (
    <dl className="m-0 flex max-w-[72ch] flex-col gap-2">
      <dt className="text-label text-ink">{label}</dt>
      <dd
        className={`m-0 min-w-0 px-4 text-body text-ink inset-ring inset-ring-transparent ${shape} ${mono ? "font-mono" : ""}`}
      >
        {block ? children : <span className="min-w-0 truncate">{children}</span>}
      </dd>
    </dl>
  );
}

const TAG_BOX =
  "flex min-h-24 min-w-0 flex-wrap content-start items-start gap-2 rounded-[var(--field-radius,var(--radius-md))] px-4 py-2.5 inset-ring";
const TAG = "inline-flex h-7 items-center gap-1 rounded-pill bg-overlay px-3 text-label text-ink";

/** A label above read-only tags in a box the size of `TagInput`'s. */
export function ReadTags({ label, tags }: { label: string; tags: string[] }) {
  return (
    <dl className="m-0 flex max-w-[72ch] flex-col gap-2">
      <dt className="text-label text-ink">{label}</dt>
      <dd className="m-0">
        <ul className={`m-0 list-none ${TAG_BOX} inset-ring-transparent`}>
          {tags.map((tag, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: stored tags may repeat
            <li key={`${i}:${tag}`} className={TAG}>
              {tag}
            </li>
          ))}
        </ul>
      </dd>
    </dl>
  );
}

/** The hint under a `TagInput`. */
export const TAG_HELP = "Press Enter to add one; paste a list for one per line.";

/** Tags with a remove button each and a trailing input; Enter adds one and a pasted list adds one per line, Backspace on an empty input removes the last. */
export function TagInput({
  tags,
  onChange,
  maxLength,
  placeholder = "Add…",
}: {
  tags: string[];
  maxLength?: number;
  onChange: (tags: string[]) => void;
  placeholder?: string;
}) {
  const [text, setText] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const control = useControlProps();

  const add = () => {
    const tag = text.trim();
    setText("");
    if (tag === "" || tags.includes(tag)) return;
    onChange([...tags, tag]);
    setAnnouncement(`Added ${tag}`);
  };
  const remove = (index: number) => {
    onChange(tags.filter((_, i) => i !== index));
    setAnnouncement(`Removed ${tags[index]}`);
  };

  return (
    <div className={`${TAG_BOX} bg-sunken inset-ring-line-strong focus-within:shadow-focus`}>
      {tags.map((tag, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: stored tags may repeat
        <span key={`${i}:${tag}`} className={TAG}>
          {tag}
          <button
            type="button"
            aria-label={`Remove ${tag}`}
            onClick={() => remove(i)}
            className="grid size-5 cursor-pointer place-items-center rounded-pill border-0 bg-transparent p-0 text-ink-muted hover:text-ink"
          >
            <span aria-hidden="true">×</span>
          </button>
        </span>
      ))}
      <input
        {...control}
        value={text}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => {
          const lines = e.clipboardData.getData("text").split(/\r?\n/);
          if (lines.length < 2) return;
          e.preventDefault();
          const added = [
            ...new Set(lines.map((l) => l.trim().slice(0, maxLength)).filter(Boolean)),
          ].filter((l) => !tags.includes(l));
          if (added.length === 0) return;
          onChange([...tags, ...added]);
          setAnnouncement(`Added ${added.join(", ")}`);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          } else if (e.key === "Backspace" && text === "" && tags.length > 0) {
            remove(tags.length - 1);
          }
        }}
        onBlur={add}
        className="h-7 min-w-24 flex-1 border-0 bg-transparent p-0 text-body text-ink outline-none placeholder:text-ink-muted"
      />
      <span role="status" className="sr-only">
        {announcement}
      </span>
    </div>
  );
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

/** Fields in two columns with a wider gutter on wide forms, one column when the form is under 560px wide. */
export function FieldGrid({ children }: { children: ReactNode }) {
  return (
    <div className="@container">
      <div className="grid grid-cols-2 gap-x-4 gap-y-4 @min-[900px]:gap-x-16 @max-[560px]:grid-cols-1">
        {children}
      </div>
    </div>
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof (value as { then?: unknown } | undefined)?.then === "function";
}

/** A one-column form, 560px wide at most unless `wide`; after a submit, and again once an async submit settles, it focuses the first invalid field. */
export function Form({
  onSubmit,
  className,
  wide,
  ...props
}: Omit<ComponentProps<"form">, "onSubmit"> & {
  onSubmit?: (event: SubmitEvent<HTMLFormElement>) => unknown;
  wide?: boolean;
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
      className={join(
        wide ? "flex flex-col gap-4" : "flex max-w-[560px] flex-col gap-4",
        className,
      )}
      {...props}
    />
  );
}
