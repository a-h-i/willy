// Read-only export of each current fit and the payload of the qualify_fit job that produced it.
import { join } from "node:path";
import { SQL } from "bun";
import { DossierSchema, JOBS } from "../../packages/shared/src/index";
import type { FitCase } from "../../packages/worker/src/bakeoff/fit";
import { parse } from "./args";

const { out } = parse([], []);
const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is required");

const sql = new SQL({ url, max: 1 });

const rows: { domain: string; score: number; payload: unknown | null }[] = await sql.begin(
  "read only",
  (tx) =>
    tx`
    SELECT c.domain, f.score, j.payload
    FROM fits f
    JOIN companies c ON c.id = f.company_id
    LEFT JOIN LATERAL (
      SELECT payload FROM jobs
      WHERE type = 'qualify_fit' AND status = 'done'
        AND payload->>'companyId' = f.company_id::text
        AND payload->>'serviceId' = f.service_id::text
        AND updated_at BETWEEN f.created_at - interval '1 second' AND f.created_at + interval '1 second'
      ORDER BY updated_at DESC LIMIT 1
    ) j ON true
    WHERE f.superseded_at IS NULL
    ORDER BY c.domain, f.service_id`,
);
await sql.close();

const cases: FitCase[] = [];
let skipped = 0;
let noJob = 0;
for (const r of rows) {
  if (r.payload === null) {
    noJob++;
    continue;
  }
  const payload = JOBS.qualify_fit.payload.safeParse(r.payload);
  const dossier = DossierSchema.safeParse(payload.data?.dossier);
  if (!payload.success || !dossier.success) {
    skipped++;
    continue;
  }
  cases.push({
    companyId: payload.data.companyId,
    serviceId: payload.data.serviceId,
    domain: r.domain,
    service: payload.data.service,
    dossier: dossier.data,
    v2Score: r.score,
  });
}

await Bun.write(join(out, "fits-input.json"), JSON.stringify(cases, null, 2));
console.log(
  `exported ${cases.length} fits to ${join(out, "fits-input.json")}; dropped ${noJob} without a matching job and ${skipped} with an unreadable payload`,
);
