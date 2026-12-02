import { useInfiniteQuery } from "@tanstack/react-query";
import type { Attachment, AttachmentPage } from "@willy/shared";
import { FileAudio, File as FileIcon, FileText, FileVideo, type LucideIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { apiUrl, unwrap } from "../api";
import { useClient } from "../client-context";
import { fileSize, shortDate } from "../format";
import { Button } from "../ui/button";
import { ScrollPanel } from "../ui/scroll-panel";
import { LEAD_FILE_EVENT } from "./entry-log";

const prefersReducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

interface TypeTile {
  icon: LucideIcon;
  label: string;
}

function tileOf(file: Attachment): TypeTile {
  const type = file.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "application/pdf") return { icon: FileText, label: "PDF" };
  if (type === "text/plain") return { icon: FileText, label: "Text" };
  if (type.startsWith("audio/")) return { icon: FileAudio, label: "Audio" };
  if (type.startsWith("video/")) return { icon: FileVideo, label: "Video" };
  const dot = file.filename.lastIndexOf(".");
  const extension = dot > 0 ? file.filename.slice(dot + 1) : "";
  return {
    icon: FileIcon,
    label: extension && extension.length <= 5 ? extension.toUpperCase() : "File",
  };
}

function Card({ file }: { file: Attachment }) {
  const content = apiUrl(`/attachments/${file.id}/content`);
  const tile = tileOf(file);
  const Icon = tile.icon;
  return (
    <a
      id={`att-${file.id}`}
      href={file.inline ? content : `${content}?download=1`}
      {...(file.inline ? { target: "_blank" } : {})}
      rel="noopener noreferrer"
      className="flex flex-none flex-col gap-3 rounded-[calc(var(--radius-lg)-var(--space-3))] bg-raised p-3 text-ink no-underline"
    >
      <div aria-hidden className="grid h-35 place-items-center overflow-hidden bg-sunken">
        {file.preview === "image" ? (
          <img src={content} alt="" loading="lazy" className="size-full object-cover" />
        ) : (
          <div className="flex flex-col items-center gap-2 text-ink-muted">
            <Icon aria-hidden size={32} strokeWidth={1.5} />
            <span className="text-caption">{tile.label}</span>
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-col px-1">
        <span dir="auto" className="truncate text-body font-semibold" title={file.filename}>
          {file.filename}
        </span>
        <span className="text-caption text-ink-muted">{`${shortDate(file.createdAt)} · ${fileSize(file.size)}`}</span>
      </div>
    </a>
  );
}

/** Every file attached to the lead's entries, newest first; a file pill in the log brings its card into view. */
export function Attachments({ companyId }: { companyId: string }) {
  const client = useClient();
  const list = useRef<HTMLDivElement>(null);
  const [wanted, setWanted] = useState<string | null>(null);

  const files = useInfiniteQuery({
    queryKey: ["lead", companyId, "attachments"],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last: AttachmentPage) => last.nextCursor ?? undefined,
    queryFn: async ({ pageParam }) =>
      unwrap<AttachmentPage>(
        await client.leads[":companyId"].attachments.$get({
          param: { companyId },
          query: pageParam ? { cursor: pageParam } : {},
        }),
      ),
  });
  const items = files.data?.pages.flatMap((p) => p.items) ?? [];
  const total = files.data?.pages[0]?.total ?? 0;

  useEffect(() => {
    const hear = (e: Event) => setWanted((e as CustomEvent<{ id: string }>).detail.id);
    window.addEventListener(LEAD_FILE_EVENT, hear);
    return () => window.removeEventListener(LEAD_FILE_EVENT, hear);
  }, []);

  useEffect(() => {
    if (!wanted || !files.data) return;
    if (files.isError) {
      setWanted(null);
      return;
    }
    const card = list.current?.querySelector<HTMLElement>(`[id="att-${wanted}"]`);
    if (card) {
      card.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "nearest",
      });
      card.focus({ preventScroll: true, focusVisible: true } as FocusOptions);
      setWanted(null);
    } else if (files.hasNextPage) {
      void files.fetchNextPage({ cancelRefetch: false });
    } else {
      setWanted(null);
    }
  });

  return (
    <section
      aria-labelledby="attachments-title"
      className="flex min-w-0 flex-[1_1_240px] flex-col gap-4"
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 id="attachments-title" className="m-0 text-title">
          Your attachments
        </h2>
        <span className="text-caption text-ink-muted">
          {files.data && `${total} ${total === 1 ? "file" : "files"}`}
        </span>
      </div>
      <ScrollPanel label="Attachments">
        <div ref={list} className="flex flex-col gap-3">
          {files.isError && <p className="m-0 text-danger-text">Could not load the attachments.</p>}
          {files.data && items.length === 0 && (
            <p className="m-0 text-ink-muted">Files you attach to entries show here.</p>
          )}
          {items.map((file) => (
            <Card key={file.id} file={file} />
          ))}
          {files.hasNextPage && (
            <Button
              variant="pill"
              className="self-center"
              disabled={files.isFetchingNextPage}
              onClick={() => files.fetchNextPage()}
            >
              Load more
            </Button>
          )}
        </div>
      </ScrollPanel>
    </section>
  );
}
