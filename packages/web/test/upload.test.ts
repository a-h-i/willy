import { afterEach, describe, expect, test } from "bun:test";
import { xhrUpload } from "../src/lead/upload";

const real = globalThis.XMLHttpRequest;
afterEach(() => {
  globalThis.XMLHttpRequest = real;
});

const file = (name: string, type: string) => new File(["x"], name, { type });

function fakeXhr(status: number | "hang") {
  const sent: {
    method?: string;
    url?: string;
    headers: Record<string, string>;
    body?: unknown;
    credentials?: boolean;
    aborted: boolean;
  } = { headers: {}, aborted: false };
  class Fake {
    upload: { onprogress?: (e: ProgressEvent) => void } = {};
    status = 0;
    withCredentials = true;
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    open(method: string, url: string) {
      sent.method = method;
      sent.url = url;
    }
    setRequestHeader(key: string, value: string) {
      sent.headers[key] = value;
    }
    send(body: unknown) {
      sent.body = body;
      sent.credentials = this.withCredentials;
      this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 } as ProgressEvent);
      if (status === "hang") return;
      queueMicrotask(() => {
        this.status = status;
        this.onload?.();
      });
    }
    abort() {
      sent.aborted = true;
      this.onabort?.();
    }
  }
  globalThis.XMLHttpRequest = Fake as unknown as typeof XMLHttpRequest;
  return sent;
}

describe("direct upload", () => {
  test("PUTs the file with its type and no credentials, reporting progress", async () => {
    const sent = fakeXhr(200);
    const pdf = file("a.pdf", "application/pdf");
    const progress: number[] = [];
    await xhrUpload(
      "https://store.example/put",
      pdf,
      (n) => progress.push(n),
      new AbortController().signal,
    );
    expect(sent.method).toBe("PUT");
    expect(sent.url).toBe("https://store.example/put");
    expect(sent.headers["Content-Type"]).toBe("application/pdf");
    expect(sent.credentials).toBe(false);
    expect(sent.body).toBe(pdf);
    expect(progress).toEqual([0.5]);
  });

  test("a file without a type is sent as application/octet-stream", async () => {
    const sent = fakeXhr(200);
    await xhrUpload(
      "https://store.example/put",
      file("a", ""),
      () => {},
      new AbortController().signal,
    );
    expect(sent.headers["Content-Type"]).toBe("application/octet-stream");
  });

  test("a refusal from the store rejects", async () => {
    fakeXhr(403);
    await expect(
      xhrUpload(
        "https://store.example/put",
        file("a", "image/png"),
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });

  test("aborting the signal stops the request and rejects", async () => {
    const sent = fakeXhr("hang");
    const controller = new AbortController();
    const upload = xhrUpload(
      "https://store.example/put",
      file("a", "image/png"),
      () => {},
      controller.signal,
    );
    const settled = upload.catch(() => {});
    controller.abort();
    expect(sent.aborted).toBe(true);
    await settled;
    await expect(upload).rejects.toThrow();
  });

  test("a signal already aborted sends nothing", async () => {
    const sent = fakeXhr(200);
    const controller = new AbortController();
    controller.abort();
    await expect(
      xhrUpload("https://store.example/put", file("a", "image/png"), () => {}, controller.signal),
    ).rejects.toThrow();
    expect(sent.method).toBeUndefined();
  });
});
