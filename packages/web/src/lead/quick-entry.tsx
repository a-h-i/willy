import { useQueryClient } from "@tanstack/react-query";
import {
  ENTRY_TEXT_MAX,
  MAX_ATTACHMENT_BYTES,
  MAX_ENTRY_ATTACHMENTS,
  type Upload,
} from "@willy/shared";
import { Paperclip, X } from "lucide-react";
import {
  type ChangeEvent,
  type KeyboardEvent,
  type SubmitEvent,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useAuth } from "../auth/use-auth";
import { useClient } from "../client-context";
import { fileSize } from "../format";
import { Button } from "../ui/button";
import { FileIntake } from "./file-intake";
import { contentTypeOf, useUploader } from "./upload";

const MAX_ROWS = 6;

type Phase = "uploading" | "done" | "failed" | "refused";

interface Item {
  key: string;
  file: File;
  phase: Phase;
  progress: number;
  id?: string;
  message?: string;
}

const REFUSALS: Record<string, string> = {
  upload_incomplete: "A file has not finished uploading. Try again.",
  attachment_size_mismatch: "A file's size changed while uploading. Remove it and attach it again.",
  unknown_attachment: "A file is no longer available. Remove it and attach it again.",
  storage_unavailable: "File storage is unavailable. Try again.",
  entry_empty: "Write a note or attach a file.",
};

async function refusal(res: { json: () => Promise<unknown> }): Promise<string> {
  try {
    const { error } = (await res.json()) as { error?: string };
    return (error && REFUSALS[error]) || "Could not add the entry.";
  } catch {
    return "Could not add the entry.";
  }
}

/** The entry bar: a note field, an attach button and files that upload as soon as they are chosen. */
export function QuickEntry({ companyId }: { companyId: string }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const uploader = useUploader();
  const { attachments } = useAuth();
  const [text, setText] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const [problem, setProblem] = useState("");
  const [sending, setSending] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const controllers = useRef(new Map<string, AbortController>());
  const latest = useRef(items);
  latest.current = items;

  const patch = (key: string, change: Partial<Item>) =>
    setItems((all) => all.map((i) => (i.key === key ? { ...i, ...change } : i)));

  const discard = (id: string) => {
    void Promise.resolve(
      client.leads[":companyId"].attachments[":id"].$delete({ param: { companyId, id } }),
    ).catch(() => {});
  };

  const run = async (key: string, file: File) => {
    const controller = new AbortController();
    controllers.current.set(key, controller);
    patch(key, { phase: "uploading", progress: 0, message: undefined, id: undefined });
    setAnnouncement(`Uploading ${file.name}`);
    let id: string | undefined;
    try {
      const res = await client.leads[":companyId"].attachments.$post({
        param: { companyId },
        json: { filename: file.name, contentType: contentTypeOf(file), size: file.size },
      });
      if (!res.ok) throw new Error(`request failed (${res.status})`);
      const upload = (await res.json()) as Upload;
      id = upload.id;
      patch(key, { id });
      controller.signal.throwIfAborted();
      await uploader(
        upload.uploadUrl,
        file,
        (progress) => patch(key, { progress }),
        controller.signal,
      );
      patch(key, { phase: "done", progress: 1 });
      setAnnouncement(`${file.name} uploaded`);
    } catch {
      if (controller.signal.aborted) {
        if (id) discard(id);
        return;
      }
      patch(key, { phase: "failed", message: "Upload failed" });
      setAnnouncement(`${file.name}: Upload failed`);
    } finally {
      controllers.current.delete(key);
    }
  };

  const addFiles = (files: File[]) => {
    if (!attachments || files.length === 0) return;
    let count = latest.current.filter((i) => i.phase !== "refused").length;
    const added: Item[] = [];
    const refused: string[] = [];
    for (const file of files) {
      const reason =
        file.size === 0
          ? "Empty file"
          : file.size > MAX_ATTACHMENT_BYTES
            ? `Over ${fileSize(MAX_ATTACHMENT_BYTES)}`
            : count >= MAX_ENTRY_ATTACHMENTS
              ? `At most ${MAX_ENTRY_ATTACHMENTS} files per entry`
              : null;
      if (reason) refused.push(`${file.name}: ${reason}`);
      else count += 1;
      added.push({
        key: crypto.randomUUID(),
        file,
        phase: reason ? "refused" : "uploading",
        progress: 0,
        message: reason ?? undefined,
      });
    }
    setItems((all) => [...all, ...added]);
    if (refused.length > 0) setAnnouncement(refused.join(". "));
    for (const item of added) if (item.phase === "uploading") void run(item.key, item.file);
  };

  const intake = useContext(FileIntake);
  useEffect(() => {
    if (!intake) return;
    intake.current = addFiles;
    return () => {
      intake.current = null;
    };
  });

  useEffect(() => {
    const running = controllers.current;
    return () => {
      for (const controller of running.values()) controller.abort();
    };
  }, []);

  const remove = (item: Item) => {
    controllers.current.get(item.key)?.abort();
    if (item.id && item.phase !== "uploading") discard(item.id);
    setItems((all) => all.filter((i) => i.key !== item.key));
    setAnnouncement(`${item.file.name} removed`);
    field.current?.focus();
  };

  const retry = (item: Item) => {
    if (item.id) discard(item.id);
    void run(item.key, item.file);
  };

  const onPick = (e: ChangeEvent<HTMLInputElement>) => {
    addFiles(Array.from(e.target.files ?? []));
    e.target.value = "";
  };

  const uploaded = items.filter((i) => i.phase === "done");
  const blocked = items.some((i) => i.phase === "uploading" || i.phase === "failed");
  const canAdd = !sending && !blocked && (text.trim() !== "" || uploaded.length > 0);

  const submit = async () => {
    if (!canAdd) return;
    setSending(true);
    setProblem("");
    const sentText = text;
    const sent = uploaded.flatMap((i) => (i.id ? [{ key: i.key, id: i.id }] : []));
    try {
      const res = await client.leads[":companyId"].entries.$post({
        param: { companyId },
        json: { text: sentText.trim(), attachmentIds: sent.map((i) => i.id) },
      });
      if (!res.ok) {
        setProblem(await refusal(res));
        return;
      }
      setText((now) => (now.startsWith(sentText) ? now.slice(sentText.length) : now));
      setItems((all) => all.filter((i) => !sent.some((s) => s.key === i.key)));
      setAnnouncement("Entry added");
      void queryClient.invalidateQueries({ queryKey: ["lead", companyId] });
      field.current?.focus();
    } catch {
      setProblem("Could not add the entry.");
    } finally {
      setSending(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    void submit();
  };

  const onSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    void submit();
  };

  const [wrapped, setWrapped] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: measures again whenever the text changes
  useLayoutEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    const style = getComputedStyle(el);
    const line = Number.parseFloat(style.lineHeight);
    if (!line) return;
    const pad = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
    const rows = Math.max(1, Math.round((el.scrollHeight - pad) / line));
    setWrapped(rows > 1);
    if (!CSS.supports("field-sizing", "content")) {
      el.style.height = `${Math.min(rows, MAX_ROWS) * line + pad}px`;
    }
  }, [text]);

  const tall = items.length > 0 || wrapped || text.includes("\n");

  return (
    <form
      aria-label="Add an entry"
      onSubmit={onSubmit}
      className={`flex flex-col gap-2 bg-overlay p-2 shadow-float ${
        tall ? "rounded-[calc(var(--radius-lg)-var(--space-3))]" : "rounded-pill"
      }`}
    >
      {items.length > 0 && (
        <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
          {items.map((item) => (
            <li
              key={item.key}
              className="flex min-w-0 items-center gap-2 rounded-pill bg-sunken py-1 pr-1 pl-3 text-caption"
            >
              <span className="min-w-0 truncate text-ink">{item.file.name}</span>
              <span className="shrink-0 text-ink-muted">{fileSize(item.file.size)}</span>
              {item.phase === "uploading" && (
                <progress
                  aria-label={`Uploading ${item.file.name}`}
                  value={item.progress}
                  max={1}
                  className="h-1 w-16 shrink-0 accent-accent"
                />
              )}
              {item.message && <span className="shrink-0 text-danger-text">{item.message}</span>}
              {item.phase === "failed" && (
                <Button size="sm" variant="pill" onClick={() => retry(item)}>
                  Try again
                </Button>
              )}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove ${item.file.name}`}
                className="size-6 shrink-0 px-0"
                onClick={() => remove(item)}
              >
                <X aria-hidden size={14} strokeWidth={1.75} />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex items-end gap-2">
        {attachments && (
          <>
            <Button
              size="icon"
              variant="ghost"
              aria-label="Attach files"
              title="Attach files"
              onClick={() => picker.current?.click()}
            >
              <Paperclip aria-hidden size={18} strokeWidth={1.75} />
            </Button>
            <input ref={picker} type="file" multiple hidden onChange={onPick} />
          </>
        )}
        <label htmlFor="quick-note" className="sr-only">
          Note
        </label>
        <textarea
          id="quick-note"
          ref={field}
          rows={1}
          value={text}
          maxLength={ENTRY_TEXT_MAX}
          placeholder={attachments ? "Take a note, or drop files here" : "Take a note"}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKeyDown}
          className={`max-h-[6lh] min-w-0 flex-1 resize-none border-0 bg-transparent py-2 text-body text-ink outline-none [field-sizing:content] placeholder:text-ink-muted ${
            attachments ? "" : "pl-3"
          }`}
        />
        <Button type="submit" variant="primary" disabled={!canAdd}>
          Add entry
        </Button>
      </div>
      <p role="alert" className="m-0 px-3 text-danger-text empty:hidden">
        {problem}
      </p>
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </form>
  );
}
