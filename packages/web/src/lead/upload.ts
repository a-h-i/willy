import { createContext, createElement, type ReactNode, useContext } from "react";

/** Sends `file` to a presigned URL, reporting progress as a fraction from 0 to 1. */
export type Uploader = (
  url: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
) => Promise<void>;

/** The Content-Type declared for a file and sent with its upload. */
export const contentTypeOf = (file: File) => file.type || "application/octet-stream";

/** PUTs the file with XMLHttpRequest, which reports upload progress; rejects on a non-2xx status, a network error and an abort. */
export const xhrUpload: Uploader = (url, file, onProgress, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("upload aborted", "AbortError"));
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    const done = () => signal.removeEventListener("abort", abort);
    request.open("PUT", url);
    request.withCredentials = false;
    request.setRequestHeader("Content-Type", contentTypeOf(file));
    request.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    request.onload = () => {
      done();
      if (request.status >= 200 && request.status < 300) resolve();
      else reject(new Error(`upload failed (${request.status})`));
    };
    request.onerror = () => {
      done();
      reject(new Error("upload failed"));
    };
    request.onabort = () => {
      done();
      reject(new DOMException("upload aborted", "AbortError"));
    };
    signal.addEventListener("abort", abort);
    request.send(file);
  });

const UploaderContext = createContext<Uploader>(xhrUpload);

export function UploaderProvider({
  uploader,
  children,
}: {
  uploader: Uploader;
  children: ReactNode;
}) {
  return createElement(UploaderContext, { value: uploader }, children);
}

export function useUploader(): Uploader {
  return useContext(UploaderContext);
}
