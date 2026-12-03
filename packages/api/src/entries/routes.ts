import { createRoute, z } from "@hono/zod-openapi";
import {
  AttachmentPageSchema,
  EntrySchema,
  LogPageSchema,
  NewAttachmentSchema,
  NewEntrySchema,
  presentAttachment,
  UploadSchema,
} from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import type { Db } from "../db/client";
import {
  ErrorSchema,
  InvalidRequestSchema,
  invalidRequestResponse,
  newRouter,
  type SessionEnv,
} from "../http";
import { errorMessage, type IssueRecorder } from "../issues/record";
import { LeadNotFoundError } from "../leads/errors";
import { asOfHeader } from "../live/as-of";
import { EntryAction, recordEntry } from "../metrics";
import { PageQuerySchema } from "../pagination";
import type { ObjectStore } from "../storage/store";
import { createUpload, discardUpload, purgeAttachments } from "./attachments";
import { contentDisposition, findAttached, listAttachments, listLog } from "./read";
import {
  createEntry,
  deleteEntry,
  SizeMismatchError,
  StorageUnavailableError,
  UnknownAttachmentError,
  UploadIncompleteError,
} from "./write";

const json = <T extends z.ZodType>(description: string, schema: T) => ({
  description,
  content: { "application/json": { schema } },
});
const body = <T extends z.ZodType>(schema: T) => ({
  content: { "application/json": { schema } },
  required: true as const,
});
const LeadParamsSchema = z.object({ companyId: z.uuid() });
const DOWNLOAD_SECONDS = 60;
const notFound = json("Lead, entry or upload not found", ErrorSchema);
const unavailable = json("The object store is not configured or did not answer", ErrorSchema);

const uploadRoute = createRoute({
  method: "post",
  path: "/leads/{companyId}/attachments",
  request: { params: LeadParamsSchema, body: body(NewAttachmentSchema) },
  responses: {
    201: json("A pending upload and its presigned PUT URL", UploadSchema),
    400: json(
      "Invalid request, or a file over the size limit",
      z.union([InvalidRequestSchema, ErrorSchema]),
    ),
    404: notFound,
    503: unavailable,
  },
});

const discardRoute = createRoute({
  method: "delete",
  path: "/leads/{companyId}/attachments/{id}",
  request: { params: LeadParamsSchema.extend({ id: z.uuid() }) },
  responses: {
    204: { description: "The pending upload is discarded" },
    400: invalidRequestResponse,
    404: notFound,
  },
});

const createRouteDef = createRoute({
  method: "post",
  path: "/leads/{companyId}/entries",
  request: { params: LeadParamsSchema, body: body(NewEntrySchema) },
  responses: {
    201: json("The written entry", EntrySchema),
    400: json(
      "Invalid request, an attachment that is not a pending upload of this lead, or a stored file of the wrong size",
      z.union([InvalidRequestSchema, ErrorSchema]),
    ),
    404: notFound,
    409: json("An upload has not reached the store yet", ErrorSchema),
    503: unavailable,
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/leads/{companyId}/entries/{entryId}",
  request: { params: LeadParamsSchema.extend({ entryId: z.uuid() }) },
  responses: {
    204: { description: "The entry is deleted; its files follow" },
    400: invalidRequestResponse,
    404: notFound,
  },
});

const logRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/log",
  request: { params: LeadParamsSchema, query: PageQuerySchema },
  responses: {
    200: json("The lead's entries and status rows, newest first", LogPageSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const attachmentsRoute = createRoute({
  method: "get",
  path: "/leads/{companyId}/attachments",
  request: { params: LeadParamsSchema, query: PageQuerySchema },
  responses: {
    200: json("The lead's attached files, newest first", AttachmentPageSchema),
    400: invalidRequestResponse,
    404: notFound,
  },
});

const contentRoute = createRoute({
  method: "get",
  path: "/attachments/{id}/content",
  request: {
    params: z.object({ id: z.uuid() }),
    query: z.object({ download: z.literal("1").optional() }),
  },
  responses: {
    302: {
      description: "A short-lived presigned URL for the file",
      headers: z.object({ Location: z.string(), "Cache-Control": z.literal("no-store") }),
    },
    400: invalidRequestResponse,
    404: json("No attached file with this id", ErrorSchema),
    503: unavailable,
  },
});

/** Dashboard routes that upload files and write and delete a lead's entries. */
export function entryRoutes(
  db: Db,
  now: () => Date = () => new Date(),
  deps: { storage: ObjectStore | null; issues: IssueRecorder },
) {
  const { storage, issues } = deps;

  /** Deletes the objects of deleting rows without holding up the response. */
  const purgeLater = (ids: string[], at: Date, log: Logger, scope: string) => {
    if (!storage || ids.length === 0) return;
    purgeAttachments(db, storage, ids, at).then(
      ({ failed }) => {
        if (failed > 0) log.error({ failed }, "attachment objects not deleted");
      },
      async (err: unknown) => {
        log.error({ err }, "attachment purge failed");
        await issues
          .record({
            level: "error",
            source: "api",
            kind: "purge",
            message: errorMessage(err),
            scope,
            err,
          })
          .catch(() => {});
      },
    );
  };

  const router = newRouter<SessionEnv>();
  router.use("/leads/:companyId/log", asOfHeader(db));
  return router
    .openapi(logRoute, async (c) => {
      try {
        return c.json(await listLog(db, c.req.valid("param").companyId, c.req.valid("query")), 200);
      } catch (err) {
        if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
        throw err;
      }
    })

    .openapi(attachmentsRoute, async (c) => {
      try {
        const page = await listAttachments(
          db,
          c.req.valid("param").companyId,
          c.req.valid("query"),
        );
        return c.json(page, 200);
      } catch (err) {
        if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
        throw err;
      }
    })

    .openapi(contentRoute, async (c) => {
      const file = await findAttached(db, c.req.valid("param").id);
      if (!file) return c.json({ error: "not_found" }, 404);
      if (!storage) return c.json({ error: "storage_unavailable" }, 503);
      const served = presentAttachment(file.contentType);
      const inline = served.inline && c.req.valid("query").download !== "1";
      const url = storage.presignGet(file.objectKey, {
        expiresInSeconds: DOWNLOAD_SECONDS,
        contentType: inline ? served.servedType : "application/octet-stream",
        disposition: contentDisposition(file.filename, inline),
      });
      c.header("Cache-Control", "no-store");
      return c.redirect(url, 302);
    })

    .openapi(
      uploadRoute,
      async (c) => {
        if (!storage) return c.json({ error: "storage_unavailable" }, 503);
        const { companyId } = c.req.valid("param");
        try {
          const upload = await createUpload(
            db,
            storage,
            companyId,
            c.var.user.id,
            c.req.valid("json"),
            now(),
          );
          c.var.log.debug({ attachmentId: upload.id }, "upload issued");
          return c.json(upload, 201);
        } catch (err) {
          if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
          throw err;
        }
      },
      (result, c) => {
        if (result.success) return;
        const tooLarge = result.error.issues.some(
          (issue) => issue.path[0] === "size" && issue.code === "too_big",
        );
        if (result.target === "json" && tooLarge) {
          return c.json({ error: "attachment_too_large" }, 400);
        }
        return c.json({ error: "invalid_request", issues: result.error.issues }, 400);
      },
    )

    .openapi(discardRoute, async (c) => {
      const { companyId, id } = c.req.valid("param");
      const at = now();
      if (!(await discardUpload(db, companyId, id, at))) return c.json({ error: "not_found" }, 404);
      purgeLater([id], at, c.var.log, "DELETE /leads/{companyId}/attachments/{id}");
      return c.body(null, 204);
    })

    .openapi(createRouteDef, async (c) => {
      const { companyId } = c.req.valid("param");
      const at = now();
      try {
        const entry = await createEntry(
          db,
          storage,
          companyId,
          c.var.user,
          c.req.valid("json"),
          at,
        );
        c.var.log.debug(
          { entryId: entry.id, attachments: entry.attachments.length },
          "entry written",
        );
        recordEntry(EntryAction.Created);
        return c.json(entry, 201);
      } catch (err) {
        if (err instanceof LeadNotFoundError) return c.json({ error: "not_found" }, 404);
        if (err instanceof UnknownAttachmentError) {
          return c.json({ error: "unknown_attachment" }, 400);
        }
        if (err instanceof SizeMismatchError) {
          purgeLater(err.ids, at, c.var.log, "POST /leads/{companyId}/entries");
          return c.json({ error: "attachment_size_mismatch" }, 400);
        }
        if (err instanceof UploadIncompleteError) {
          return c.json({ error: "upload_incomplete" }, 409);
        }
        if (err instanceof StorageUnavailableError) {
          return c.json({ error: "storage_unavailable" }, 503);
        }
        throw err;
      }
    })

    .openapi(deleteRoute, async (c) => {
      const { companyId, entryId } = c.req.valid("param");
      const at = now();
      const ids = await deleteEntry(db, companyId, entryId, at);
      if (ids === null) return c.json({ error: "not_found" }, 404);
      recordEntry(EntryAction.Deleted);
      c.var.log.debug({ entryId, attachments: ids.length }, "entry deleted");
      purgeLater(ids, at, c.var.log, "DELETE /leads/{companyId}/entries/{entryId}");
      return c.body(null, 204);
    });
}
