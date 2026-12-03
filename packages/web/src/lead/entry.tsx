import type { Entry, Transition, Verdict } from "@willy/shared";
import { Paperclip } from "lucide-react";
import { entryTime, fileSize, initials } from "../format";
import { Button } from "../ui/button";
import { StatusChip } from "../ui/status-chip";

const VERDICT_WORDS: Record<Verdict, string> = {
  below_cutoff: "below the cutoff",
  llm_disqualified: "ruled out by the model",
  no_service_passes: "no service passes",
};

const names = (services: Transition["services"]) => services.map((s) => s.name).join(", ");

function notes(t: Transition): string[] {
  const out: string[] = [];
  if (t.reset) out.push("re-qualified");
  if (t.actor === "willy" && t.to === "ready" && t.services.length > 0)
    out.push(`qualified for ${names(t.services)}`);
  if (t.actor === "willy" && t.to === "new" && t.verdict) out.push(VERDICT_WORDS[t.verdict]);
  if (t.to === "contacted" && t.services.length > 0) out.push(`pitched ${names(t.services)}`);
  if (t.to === "won" && t.services.length > 0) out.push(`bought ${names(t.services)}`);
  if (t.reason) out.push(t.reason);
  return out;
}

const TILE =
  "grid size-10 shrink-0 place-items-center rounded-[calc(var(--radius-lg)-var(--space-3))]";
const BODY = "rounded-[calc(var(--radius-lg)-var(--space-3))]";

/** An automatic status change: willy's tile and an outlined body. */
export function StatusEntry({ transition: t }: { transition: Transition }) {
  return (
    <article className="grid grid-cols-[40px_minmax(0,1fr)] gap-3">
      <span aria-hidden className={`${TILE} bg-accent-soft font-bold text-accent`}>
        w
      </span>
      <div className={`${BODY} flex min-w-0 flex-col gap-2 px-4 py-3 inset-ring inset-ring-line`}>
        <p className="m-0">
          status: <StatusChip status={t.to} />
          {notes(t).map((note) => ` · ${note}`)}
        </p>
        <span className="text-caption text-ink-muted">
          {`willy · ${entryTime(t.at)}${t.actor === "user" && t.by ? ` · set by ${t.by.name}` : ""}`}
        </span>
      </div>
    </article>
  );
}

const NAME_CHARS = 30;

/** The start of an entry's text, or its first file's name, for naming its controls. */
function entryStart(entry: Entry): string {
  const chars = [...entry.text.replace(/\s+/g, " ").trim()];
  const start =
    chars.length > NAME_CHARS
      ? `${chars.slice(0, NAME_CHARS).join("").trimEnd()}…`
      : chars.join("") || entry.attachments[0]?.filename;
  return start ? `\u2068“${start}”\u2069 ` : "";
}

const seconds = (iso: string) => String(new Date(iso).getSeconds()).padStart(2, "0");

/** A note a person wrote, with its files; `onFile` hears which file pill was used. */
export function UserEntry({
  entry,
  onDelete,
  onFile,
}: {
  entry: Entry;
  onDelete: (entry: Entry) => void;
  onFile: (id: string) => void;
}) {
  const time = entryTime(entry.createdAt);
  const start = entryStart(entry);
  return (
    <article className="grid grid-cols-[40px_minmax(0,1fr)] gap-3">
      <span aria-hidden className={`${TILE} bg-overlay font-semibold text-ink`}>
        {initials(entry.author.name)}
      </span>
      <div className={`${BODY} flex min-w-0 flex-col gap-3 bg-raised p-4`}>
        {entry.text && <p className="m-0 whitespace-pre-wrap break-words">{entry.text}</p>}
        {entry.attachments.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {entry.attachments.map((file) => (
              <a
                key={file.id}
                href={`#att-${file.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  onFile(file.id);
                }}
                className="inline-flex h-8 min-w-0 items-center gap-2 rounded-pill bg-sunken px-3 text-caption font-medium text-ink no-underline"
              >
                <Paperclip aria-hidden size={14} strokeWidth={1.75} className="shrink-0" />
                <span className="min-w-0 break-all">{`${file.filename} · ${fileSize(file.size)}`}</span>
              </a>
            ))}
          </div>
        )}
        <div className="flex items-center gap-2">
          <span className="text-caption text-ink-muted">{`${entry.author.name} · ${time}`}</span>
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto"
            data-entry-delete={entry.id}
            aria-label={`Delete entry ${start}by ${entry.author.name}, ${time}:${seconds(entry.createdAt)}`}
            onClick={() => onDelete(entry)}
          >
            Delete
          </Button>
        </div>
      </div>
    </article>
  );
}
