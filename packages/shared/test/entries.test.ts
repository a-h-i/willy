import { describe, expect, test } from "bun:test";
import {
  MAX_ATTACHMENT_BYTES,
  NewAttachmentSchema,
  NewEntrySchema,
  presentAttachment,
} from "../src/entries";

describe("presentAttachment", () => {
  test("png, jpeg, gif, webp and avif preview as images inline", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]) {
      expect(presentAttachment(type)).toEqual({ preview: "image", inline: true, servedType: type });
    }
  });

  test("pdf, plain text, mp3 and mp4 are inline without a preview", () => {
    expect(presentAttachment("application/pdf")).toEqual({
      preview: null,
      inline: true,
      servedType: "application/pdf",
    });
    expect(presentAttachment("text/plain")).toEqual({
      preview: null,
      inline: true,
      servedType: "text/plain; charset=utf-8",
    });
    for (const type of ["audio/mpeg", "audio/mp4", "audio/ogg", "video/mp4", "video/webm"]) {
      expect(presentAttachment(type)).toEqual({ preview: null, inline: true, servedType: type });
    }
  });

  test("html, svg and unknown types are served as octet-stream attachments", () => {
    for (const type of ["text/html", "image/svg+xml", "application/x-loman", "", "nonsense"]) {
      expect(presentAttachment(type)).toEqual({
        preview: null,
        inline: false,
        servedType: "application/octet-stream",
      });
    }
  });

  test("a type with parameters or capitals is matched", () => {
    expect(presentAttachment("Image/PNG; name=a.png")).toEqual({
      preview: "image",
      inline: true,
      servedType: "image/png",
    });
    expect(presentAttachment(" TEXT/plain;charset=latin1")).toEqual({
      preview: null,
      inline: true,
      servedType: "text/plain; charset=utf-8",
    });
  });
});

describe("NewAttachmentSchema", () => {
  test("an empty content type becomes octet-stream and names are trimmed", () => {
    expect(
      NewAttachmentSchema.parse({ filename: "  plan.pdf ", contentType: "  ", size: 1 }),
    ).toEqual({ filename: "plan.pdf", contentType: "application/octet-stream", size: 1 });
  });

  test("a size from 1 to the limit is accepted", () => {
    const at = (size: number) =>
      NewAttachmentSchema.safeParse({ filename: "a", contentType: "text/plain", size }).success;
    expect([at(0), at(1), at(MAX_ATTACHMENT_BYTES), at(MAX_ATTACHMENT_BYTES + 1), at(1.5)]).toEqual(
      [false, true, true, false, false],
    );
  });

  test("a file name with a bidi control character is refused", () => {
    for (const mark of ["\u202a", "\u202e", "\u2066", "\u2069", "\u200e", "\u200f", "\u061c"]) {
      const filename = `invoice${mark}fdp.exe`;
      expect(
        NewAttachmentSchema.safeParse({ filename, contentType: "text/plain", size: 1 }).success,
      ).toBe(false);
    }
  });

  test("a file name with a control character, C1 included, is refused", () => {
    for (const filename of ["a\u0000b", "a\nb", "a\u001fb", "a\u007fb", "a\u0080b", "a\u009fb"]) {
      expect(
        NewAttachmentSchema.safeParse({ filename, contentType: "text/plain", size: 1 }).success,
      ).toBe(false);
    }
    expect(
      NewAttachmentSchema.safeParse({
        filename: "Präsentation – Q4 ✓.pdf",
        contentType: "text/plain",
        size: 1,
      }).success,
    ).toBe(true);
  });
});

describe("NewEntrySchema", () => {
  test("text or an attachment is required", () => {
    const result = NewEntrySchema.safeParse({ text: "   " });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toMatchObject([{ path: ["text"], message: "entry_empty" }]);
    expect(
      NewEntrySchema.parse({ attachmentIds: ["0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01"] }),
    ).toEqual({ text: "", attachmentIds: ["0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01"] });
  });

  test("an id given twice, in any case, is refused", () => {
    const id = "0b5e6c1e-2a43-4c6e-9d7c-5d3f8c0e1a01";
    expect(NewEntrySchema.safeParse({ attachmentIds: [id, id.toUpperCase()] }).success).toBe(false);
  });

  test("text with a NUL is refused", () => {
    expect(NewEntrySchema.safeParse({ text: "a\u0000b" }).success).toBe(false);
  });
});
