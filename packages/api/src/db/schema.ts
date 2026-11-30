import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });

export const workers = pgTable("workers", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  tokenHash: text("token_hash").notNull().unique(),
  capabilities: text("capabilities").array().notNull().default(sql`'{}'::text[]`),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
  lastSeenAt: timestamptz("last_seen_at"),
  revokedAt: timestamptz("revoked_at"),
});

export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    requires: text("requires").array().notNull().default(sql`'{}'::text[]`),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    idempotencyKey: text("idempotency_key"),
    runAfter: timestamptz("run_after").notNull().defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    leasedBy: uuid("leased_by").references(() => workers.id),
    result: jsonb("result"),
    lastError: text("last_error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("jobs_status_run_after_idx").on(t.status, t.runAfter),
    uniqueIndex("jobs_active_idempotency_key_idx")
      .on(t.idempotencyKey)
      .where(sql`${t.status} IN ('queued', 'leased')`),
  ],
);

export const services = pgTable("services", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  pitch: text("pitch").notNull(),
  priceNotes: text("price_notes").notNull().default(""),
  targetSignals: text("target_signals").array().notNull().default(sql`'{}'::text[]`),
  disqualifiers: text("disqualifiers").array().notNull().default(sql`'{}'::text[]`),
  priorityWeight: real("priority_weight").notNull().default(1),
  active: boolean("active").notNull().default(true),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
  updatedAt: timestamptz("updated_at").notNull().defaultNow(),
});
