import { createRoute, z } from "@hono/zod-openapi";
import { ReadyQuerySchema } from "@willy/shared";
import type { Logger } from "@willy/shared/log";
import type { Db } from "../db/client";
import { contentDisposition } from "../entries/read";
import { invalidRequestResponse, newRouter, type SessionEnv } from "../http";
import { AS_OF_HEADER } from "../live/as-of";
import { aboutSheet } from "./about";
import { readExport } from "./read";
import { leadSheets } from "./sheets-lead";
import { rankingSheets } from "./sheets-ranking";
import { ROW_MAX, SheetTooLongError, writeWorkbook } from "./workbook";

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const TooManyRowsSchema = z.object({
  error: z.literal("too_many_rows"),
  issues: z.array(z.object({ sheet: z.string(), rows: z.number().int(), limit: z.number().int() })),
});

const exportRoute = createRoute({
  method: "get",
  path: "/leads/ready/export",
  request: { query: ReadyQuerySchema },
  responses: {
    200: {
      description: "The Ready leads the board shows for the query, as an xlsx workbook",
      content: { [XLSX]: { schema: z.string().openapi({ format: "binary" }) } },
    },
    400: invalidRequestResponse,
    422: {
      description: "A sheet would pass the spreadsheet row limit",
      content: { "application/json": { schema: TooManyRowsSchema } },
    },
  },
});

/** The Ready board's export as one xlsx workbook. */
export function exportRoutes(db: Db, { webOrigin, logger }: { webOrigin: string; logger: Logger }) {
  return newRouter<SessionEnv>().openapi(exportRoute, async (c) => {
    const user = c.get("user");
    const started = performance.now();
    const snapshot = await readExport(db, c.req.valid("query"));
    const sheets = [...rankingSheets(snapshot, webOrigin), ...leadSheets(snapshot)];
    let buffer: Buffer;
    try {
      buffer = await writeWorkbook([aboutSheet(snapshot, user, sheets), ...sheets]);
    } catch (e) {
      if (e instanceof SheetTooLongError)
        return c.json(
          {
            error: "too_many_rows" as const,
            issues: [{ sheet: e.sheet, rows: e.rows, limit: ROW_MAX }],
          },
          422,
        );
      throw e;
    }
    const ms = Math.round(performance.now() - started);
    logger.info({ userId: user.id, leads: snapshot.leads.length, ms }, "ready leads exported");
    const filename = `willy-ready-leads-${snapshot.asOf.replace(/[:.]/g, "")}.xlsx`;
    return c.body(
      new Uint8Array(buffer.buffer as ArrayBuffer, buffer.byteOffset, buffer.byteLength),
      200,
      {
        "Content-Type": XLSX,
        "Content-Disposition": contentDisposition(filename, false),
        [AS_OF_HEADER]: snapshot.asOf,
        "Cache-Control": "no-store",
      },
    );
  });
}
