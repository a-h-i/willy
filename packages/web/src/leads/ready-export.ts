import { formatCount, type ReadyQuery, readyQueryParams } from "@willy/shared";
import { useRef, useState } from "react";
import { guarded } from "../api";
import { useClient } from "../client-context";

const FALLBACK_NAME = "willy-ready-leads.xlsx";

type TooManyRows = { issues?: { sheet: string; rows: number; limit: number }[] };

/** The file name a Content-Disposition header gives, its UTF-8 form first. */
function fileNameOf(header: string | null): string {
  const encoded = header && /filename\*=UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded);
    } catch {}
  }
  return (header && /filename="([^"]+)"/i.exec(header)?.[1]) || FALLBACK_NAME;
}

function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

async function failureLine(res: { status: number; json(): Promise<unknown> }): Promise<string> {
  if (res.status === 401) return "Your session has ended. Sign in again to export.";
  if (res.status === 422) {
    const issue = ((await res.json()) as TooManyRows).issues?.[0];
    if (issue)
      return `The ${issue.sheet} sheet would need ${formatCount(issue.rows)} rows, more than a spreadsheet holds (${formatCount(issue.limit)}). Narrow the filters and export again.`;
  }
  return "Could not build the export. Try again.";
}

/** Saves the Ready export for the board's search and filters; `busy` while it builds, `error` when it fails. */
export function useReadyExport(query: ReadyQuery) {
  const client = useClient();
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    await guarded(async () => {
      const res = await client.leads.ready.export.$get({ query: readyQueryParams(query) });
      if (res.status === 200)
        return save(await res.blob(), fileNameOf(res.headers.get("content-disposition")));
      setError(await failureLine(res));
    }, setError);
    running.current = false;
    setBusy(false);
  };
  return { busy, error, run };
}
