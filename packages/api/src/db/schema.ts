import type {
  CandidateFacts,
  ContactRole,
  ContactUrl,
  DraftChannels,
  EmailSource,
  Filters,
  IssueLevel,
  IssueSource,
  LeadStatus,
  ReadinessDetail,
  RobotsResult,
  SourceConfig,
  SourceKind,
  TransitionActor,
  Verdict,
} from "@willy/shared";
import type {
  EntityType,
  HttpTool,
  JsonValue,
  PipelineDoc,
  SessionLane,
  ToolDeclaration,
} from "@willy/shared/engine";
import { desc, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { Admitted } from "../companies/admit";
import type { RunTrigger } from "../engine/types";

const timestamptz = (name: string) => timestamp(name, { withTimezone: true });
const timestamptzMs = (name: string) => timestamp(name, { withTimezone: true, precision: 3 });

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  passwordHash: text("password_hash").notNull(),
  createdAt: timestamptzMs("created_at").notNull(),
  createdBy: uuid("created_by").references((): AnyPgColumn => users.id),
  disabledAt: timestamptzMs("disabled_at"),
  leadsLookedAt: timestamptzMs("leads_looked_at"),
});

export const sessions = pgTable(
  "sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamptzMs("created_at").notNull(),
    lastSeenAt: timestamptzMs("last_seen_at").notNull(),
    expiresAt: timestamptzMs("expires_at").notNull(),
  },
  (t) => [
    index("sessions_user_id_idx").on(t.userId),
    index("sessions_expires_at_idx").on(t.expiresAt),
  ],
);

/** A personal MCP token; only its SHA-256 is stored. */
export const userTokens = pgTable(
  "user_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamptzMs("created_at").notNull(),
    lastUsedAt: timestamptzMs("last_used_at"),
    revokedAt: timestamptzMs("revoked_at"),
  },
  (t) => [
    uniqueIndex("user_tokens_active_name_idx")
      .on(t.userId, t.name)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

/** robots.txt as read per site origin, shared by every worker: used until `revalidate_at`, kept until `expires_at`. */
export const robotsCache = pgTable(
  "robots_cache",
  {
    origin: text("origin").primaryKey(),
    result: jsonb("result").$type<RobotsResult>().notNull(),
    etag: text("etag"),
    lastModified: text("last_modified"),
    fetchedAt: timestamptzMs("fetched_at").notNull(),
    revalidateAt: timestamptzMs("revalidate_at").notNull(),
    expiresAt: timestamptzMs("expires_at").notNull(),
  },
  (t) => [index("robots_cache_expires_at_idx").on(t.expiresAt)],
);

export const workers = pgTable(
  "workers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastSeenAt: timestamptz("last_seen_at"),
    revokedAt: timestamptz("revoked_at"),
  },
  (t) => [uniqueIndex("workers_active_name_idx").on(t.name).where(sql`${t.revokedAt} IS NULL`)],
);

export type SessionEndReason = "closed" | "revoked" | "expired";

/** One running worker process, opened by identify under a worker token. */
export const workerSessions = pgTable(
  "worker_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workerId: uuid("worker_id")
      .notNull()
      .references(() => workers.id),
    protocolVersion: integer("protocol_version").notNull(),
    buildVersion: text("build_version").notNull(),
    instance: text("instance").notNull(),
    capabilities: text("capabilities").array().notNull(),
    lanes: jsonb("lanes").$type<SessionLane[]>().notNull(),
    /** The `tool:<name>` capabilities whose tools the session declares side-effecting. */
    sideEffectTools: text("side_effect_tools").array().notNull().default(sql`'{}'::text[]`),
    createdAt: timestamptz("created_at").notNull(),
    lastHeartbeatAt: timestamptz("last_heartbeat_at").notNull(),
    expiresAt: timestamptz("expires_at").notNull(),
    endedAt: timestamptz("ended_at"),
    endReason: text("end_reason").$type<SessionEndReason>(),
  },
  (t) => [
    index("worker_sessions_worker_id_idx").on(t.workerId),
    index("worker_sessions_expires_at_idx").on(t.expiresAt),
  ],
);

/** A tool or model capability some session has identified with, kept after its sessions end. */
export const capabilityOffers = pgTable("capability_offers", {
  capability: text("capability").primaryKey(),
  /** The declaration of a `tool:*` capability as last identified; null for a model. */
  tool: jsonb("tool").$type<ToolDeclaration>(),
  lastOfferedAt: timestamptz("last_offered_at").notNull(),
});

/** HTTP tools the app defines; opted-in workers offer them as `tool:<name>`. */
export const httpTools = pgTable("http_tools", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  description: text("description").notNull(),
  inputSchema: jsonb("input_schema").$type<HttpTool["inputSchema"]>().notNull(),
  sideEffect: boolean("side_effect").notNull(),
  method: text("method").$type<HttpTool["method"]>().notNull(),
  url: text("url").notNull(),
  headers: jsonb("headers").$type<HttpTool["headers"]>().notNull(),
  body: text("body"),
  findingMap: jsonb("finding_map").$type<HttpTool["findingMap"]>().notNull(),
  createdAt: timestamptzMs("created_at").notNull(),
  updatedAt: timestamptzMs("updated_at").notNull(),
});

export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull(),
    payload: jsonb("payload").notNull(),
    requires: text("requires").array().notNull().default(sql`'{}'::text[]`),
    requiresAny: text("requires_any").array().notNull().default(sql`'{}'::text[]`),
    /** The entry of `requires_any` the lease chose. */
    connector: text("connector"),
    status: text("status").notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    idempotencyKey: text("idempotency_key"),
    runAfter: timestamptz("run_after").notNull().defaultNow(),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamptz("lease_expires_at"),
    leasedBySession: uuid("leased_by_session").references(() => workerSessions.id, {
      onDelete: "set null",
    }),
    priority: integer("priority").notNull().default(0),
    /** Set at claim when the claiming session declares one of `requires` side-effecting; such a job never requeues. */
    sideEffect: boolean("side_effect").notNull().default(false),
    result: jsonb("result"),
    lastError: text("last_error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("jobs_status_priority_run_after_idx").on(t.status, desc(t.priority), t.runAfter),
    uniqueIndex("jobs_active_idempotency_key_idx")
      .on(t.idempotencyKey)
      .where(sql`${t.status} IN ('queued', 'leased')`),
    index("jobs_leased_by_session_idx")
      .on(t.leasedBySession)
      .where(sql`${t.leasedBySession} IS NOT NULL`),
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
  active: boolean("active").notNull().default(false),
  activatedAt: timestamptzMs("activated_at"),
  createdAt: timestamptz("created_at").notNull().defaultNow(),
  updatedAt: timestamptzMs("updated_at").notNull().defaultNow(),
  updatedBy: uuid("updated_by").references(() => users.id),
  updatedVia: text("updated_via"),
});

export const customerProfiles = pgTable(
  "customer_profiles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull().unique(),
    sizeMin: integer("size_min"),
    sizeMax: integer("size_max"),
    regions: text("regions").array().notNull().default(sql`'{}'::text[]`),
    stages: text("stages").array().notNull().default(sql`'{}'::text[]`),
    industries: text("industries").array().notNull().default(sql`'{}'::text[]`),
    roleKinds: text("role_kinds")
      .array()
      .$type<ContactRole[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    titles: text("titles").array().notNull().default(sql`'{}'::text[]`),
    pains: text("pains").array().notNull().default(sql`'{}'::text[]`),
    triggers: text("triggers").array().notNull().default(sql`'{}'::text[]`),
    createdAt: timestamptzMs("created_at").notNull(),
    updatedAt: timestamptzMs("updated_at").notNull(),
    updatedBy: uuid("updated_by").references(() => users.id),
    updatedVia: text("updated_via"),
  },
  (t) => [check("customer_profiles_size_order", sql`${t.sizeMax} >= ${t.sizeMin}`)],
);

export const customerProfileServices = pgTable(
  "customer_profile_services",
  {
    profileId: uuid("profile_id")
      .notNull()
      .references(() => customerProfiles.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.profileId, t.serviceId] }),
    index("customer_profile_services_service_idx").on(t.serviceId),
  ],
);

export const sources = pgTable(
  "sources",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: text("kind").$type<SourceKind>().notNull(),
    name: text("name").notNull().unique(),
    config: jsonb("config").$type<SourceConfig>().notNull(),
    filters: jsonb("filters").$type<Filters>().notNull(),
    filterVersion: integer("filter_version").notNull().default(1),
    intervalMinutes: integer("interval_minutes").notNull().default(1440),
    maxNewPerRun: integer("max_new_per_run").notNull().default(200),
    enabled: boolean("enabled").notNull().default(false),
    weight: real("weight").notNull().default(1),
    lastRunAt: timestamptz("last_run_at"),
    cursorAt: timestamptzMs("cursor_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("sources_one_manual_idx").on(t.kind).where(sql`${t.kind} = 'manual'`)],
);

export const sourceRuns = pgTable(
  "source_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    jobId: uuid("job_id"),
    startedAt: timestamptzMs("started_at").notNull().defaultNow(),
    finishedAt: timestamptz("finished_at"),
    found: integer("found").notNull().default(0),
    dropped: integer("dropped").notNull().default(0),
    created: integer("created").notNull().default(0),
    merged: integer("merged").notNull().default(0),
    dropReasons: jsonb("drop_reasons").$type<Record<string, number>>().notNull().default({}),
    addedBy: uuid("added_by").references(() => users.id, { onDelete: "set null" }),
    domain: text("domain"),
  },
  (t) => [uniqueIndex("source_runs_job_id_idx").on(t.jobId)],
);

export const settings = pgTable("settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
});

export const companies = pgTable(
  "companies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    domain: text("domain").notNull().unique(),
    name: text("name").notNull(),
    firstSeenAt: timestamptz("first_seen_at").notNull().defaultNow(),
    lastSeenAt: timestamptz("last_seen_at").notNull().defaultNow(),
    sourceRunId: uuid("source_run_id").references(() => sourceRuns.id, { onDelete: "set null" }),
  },
  (t) => [
    index("companies_source_run_id_idx").on(t.sourceRunId),
    index("companies_name_trgm_idx").using("gin", t.name.op("gin_trgm_ops")),
  ],
);

export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    nameKey: text("name_key").notNull(),
    title: text("title"),
    roleKinds: text("role_kinds")
      .array()
      .$type<ContactRole[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    email: text("email"),
    emailSource: text("email_source").$type<EmailSource>(),
    knownPersonally: boolean("known_personally").notNull().default(false),
    urls: jsonb("urls").$type<ContactUrl[]>().notNull().default([]),
    /** Scalar fields a person set; the merge never overwrites them. */
    userFields: text("user_fields").array().notNull().default(sql`'{}'::text[]`),
    hiddenAt: timestamptzMs("hidden_at"),
    hiddenBy: uuid("hidden_by").references(() => users.id),
    createdAt: timestamptzMs("created_at").notNull(),
    updatedAt: timestamptzMs("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("contacts_company_name_key_idx").on(t.companyId, t.nameKey),
    check("contacts_hidden_by_whom", sql`(${t.hiddenAt} IS NULL) = (${t.hiddenBy} IS NULL)`),
  ],
);

/** Every name key a contact has had, so a renamed contact is still found by its earlier names. */
export const contactNameKeys = pgTable(
  "contact_name_keys",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    nameKey: text("name_key").notNull(),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.nameKey] })],
);

/** Draft versions; a slot is (company, role kind, service) and holds one current version. */
export const drafts = pgTable(
  "drafts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    roleKind: text("role_kind").$type<ContactRole>().notNull(),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id")
      .notNull()
      .references(() => contacts.id),
    channels: jsonb("channels").$type<DraftChannels>().notNull(),
    profileIds: uuid("profile_ids").array().notNull().default(sql`'{}'::uuid[]`),
    basedOnId: uuid("based_on_id").references((): AnyPgColumn => drafts.id),
    authorId: uuid("author_id")
      .notNull()
      .references(() => users.id),
    via: text("via").notNull(),
    model: text("model"),
    createdAt: timestamptzMs("created_at").notNull(),
    supersededAt: timestamptzMs("superseded_at"),
  },
  (t) => [
    uniqueIndex("drafts_current_idx")
      .on(t.companyId, t.roleKind, t.serviceId)
      .where(sql`${t.supersededAt} IS NULL`),
    index("drafts_history_idx").on(t.companyId, t.serviceId, t.roleKind, desc(t.seq)),
  ],
);

export const companySources = pgTable(
  "company_sources",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    facts: jsonb("facts").$type<CandidateFacts>().notNull(),
    sourceUrl: text("source_url").notNull(),
    firstSeenAt: timestamptz("first_seen_at").notNull().defaultNow(),
    seenAt: timestamptz("seen_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.sourceId] })],
);

export const leads = pgTable(
  "leads",
  {
    companyId: uuid("company_id")
      .primaryKey()
      .references(() => companies.id, { onDelete: "cascade" }),
    status: text("status").$type<LeadStatus>().notNull().default("new"),
    statusAt: timestamptzMs("status_at").notNull(),
    userActedAt: timestamptzMs("user_acted_at"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    lastEntryAt: timestamptzMs("last_entry_at"),
  },
  (t) => [
    index("leads_status_at_idx").on(t.status, desc(t.statusAt), desc(t.companyId)),
    index("leads_in_talks_idx")
      .on(
        sql`((${t.status} = 'talking')::int) DESC`,
        sql`(greatest(${t.statusAt}, ${t.lastEntryAt})) DESC`,
        desc(t.companyId),
      )
      .where(sql`${t.status} in ('replied', 'talking')`),
  ],
);

export const leadTransitions = pgTable(
  "lead_transitions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    fromStatus: text("from_status").$type<LeadStatus>(),
    toStatus: text("to_status").$type<LeadStatus>().notNull(),
    actor: text("actor").$type<TransitionActor>().notNull(),
    reason: text("reason"),
    verdict: text("verdict").$type<Verdict>(),
    reset: boolean("reset").notNull().default(false),
    at: timestamptzMs("at").notNull(),
    userId: uuid("user_id").references(() => users.id),
  },
  (t) => [
    index("lead_transitions_company_at_idx").on(t.companyId, desc(t.at), desc(t.id)),
    index("lead_transitions_to_status_at_idx").on(t.toStatus, t.at),
  ],
);

export const leadTransitionServices = pgTable(
  "lead_transition_services",
  {
    transitionId: uuid("transition_id")
      .notNull()
      .references(() => leadTransitions.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id").notNull(),
    serviceName: text("service_name").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.transitionId, t.serviceId] }),
    index("lead_transition_services_service_id_idx").on(t.serviceId),
  ],
);

export const leadEntries = pgTable(
  "lead_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    text: text("text").notNull(),
    createdAt: timestamptzMs("created_at").notNull(),
  },
  (t) => [index("lead_entries_company_created_idx").on(t.companyId, desc(t.createdAt), desc(t.id))],
);

/** An uploaded file: pending (no entry), attached (an entry) or deleting (`deleted_at` set). */
export const attachments = pgTable(
  "attachments",
  {
    id: uuid("id").primaryKey(),
    companyId: uuid("company_id").notNull(),
    entryId: uuid("entry_id").references(() => leadEntries.id, { onDelete: "set null" }),
    uploadedBy: uuid("uploaded_by")
      .notNull()
      .references(() => users.id),
    objectKey: text("object_key").notNull().unique(),
    filename: text("filename").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
    createdAt: timestamptzMs("created_at").notNull(),
    deletedAt: timestamptzMs("deleted_at"),
    purgeAttemptedAt: timestamptzMs("purge_attempted_at"),
  },
  (t) => [
    index("attachments_company_created_idx")
      .on(t.companyId, desc(t.createdAt), desc(t.id))
      .where(sql`${t.entryId} IS NOT NULL AND ${t.deletedAt} IS NULL`),
    index("attachments_entry_id_idx").on(t.entryId),
    index("attachments_sweep_idx")
      .on(t.createdAt)
      .where(sql`${t.entryId} IS NULL OR ${t.deletedAt} IS NOT NULL`),
  ],
);

export const issues = pgTable(
  "issues",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    fingerprint: text("fingerprint").notNull().unique(),
    level: text("level").$type<IssueLevel>().notNull(),
    source: text("source").$type<IssueSource>().notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    lastMessage: text("last_message").notNull(),
    detail: jsonb("detail").$type<Record<string, string>>().notNull().default({}),
    count: integer("count").notNull(),
    firstSeenAt: timestamptzMs("first_seen_at").notNull(),
    lastSeenAt: timestamptzMs("last_seen_at").notNull(),
    resolvedAt: timestamptzMs("resolved_at"),
  },
  (t) => [index("issues_resolved_last_seen_idx").on(t.resolvedAt, desc(t.lastSeenAt), desc(t.id))],
);

export type RunState = "running" | "done" | "stopped";
export type RunNodeState = "pending" | "queued" | "held" | "done" | "skipped" | "failed";
export type EvidenceSourceKind = "step" | "user";

/** A named pipeline; its graph lives in its versions. */
export const pipelines = pgTable("pipelines", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdAt: timestamptzMs("created_at").notNull().defaultNow(),
  updatedAt: timestamptzMs("updated_at").notNull().defaultNow(),
});

/** One saved graph of a pipeline; runs pin the version they started on. */
export const pipelineVersions = pgTable(
  "pipeline_versions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pipelineId: uuid("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    doc: jsonb("doc").$type<PipelineDoc>().notNull(),
    createdAt: timestamptzMs("created_at").notNull().defaultNow(),
  },
  (t) => [uniqueIndex("pipeline_versions_pipeline_version_idx").on(t.pipelineId, t.version)],
);

/** An enabled cron trigger of a pipeline's latest version and when it is next due. */
export const pipelineCrons = pgTable(
  "pipeline_crons",
  {
    pipelineId: uuid("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    everyMinutes: integer("every_minutes").notNull(),
    nextAt: timestamptzMs("next_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.pipelineId, t.nodeId] }),
    index("pipeline_crons_next_at_idx").on(t.nextAt),
  ],
);

/** A subscribe trigger of a pipeline's latest version and the emitting node it listens to. */
export const pipelineSubscriptions = pgTable(
  "pipeline_subscriptions",
  {
    pipelineId: uuid("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    fromPipelineId: uuid("from_pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    fromNodeId: text("from_node_id").notNull(),
  },
  (t) => [
    primaryKey({
      name: "pipeline_subscriptions_pk",
      columns: [t.pipelineId, t.nodeId, t.fromPipelineId, t.fromNodeId],
    }),
    index("pipeline_subscriptions_from_idx").on(t.fromPipelineId, t.fromNodeId),
  ],
);

/** One pass of a pipeline version over one entity, or over none for a pipeline that finds entities. */
export const runs = pgTable(
  "runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    pipelineId: uuid("pipeline_id")
      .notNull()
      .references(() => pipelines.id, { onDelete: "cascade" }),
    versionId: uuid("version_id")
      .notNull()
      .references(() => pipelineVersions.id),
    entityType: text("entity_type").$type<EntityType>(),
    entityId: uuid("entity_id"),
    state: text("state").$type<RunState>().notNull(),
    reason: text("reason"),
    trigger: jsonb("trigger").$type<RunTrigger>().notNull(),
    createdAt: timestamptzMs("created_at").notNull().defaultNow(),
    finishedAt: timestamptzMs("finished_at"),
  },
  (t) => [
    uniqueIndex("runs_active_idx")
      .on(t.pipelineId, t.entityType, t.entityId)
      .where(sql`${t.state} = 'running'`),
    uniqueIndex("runs_active_source_idx")
      .on(t.pipelineId)
      .where(sql`${t.state} = 'running' AND ${t.entityId} IS NULL`),
    index("runs_entity_created_idx").on(t.entityType, t.entityId, desc(t.createdAt)),
    index("runs_pipeline_version_idx").on(t.pipelineId, t.versionId),
  ],
);

/** A node's state within a run: the out ports it took and the step job it queued. */
export const runNodes = pgTable(
  "run_nodes",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    state: text("state").$type<RunNodeState>().notNull(),
    ports: text("ports").array().notNull().default(sql`'{}'::text[]`),
    jobId: uuid("job_id"),
    error: text("error"),
    admitted: jsonb("admitted").$type<Admitted>(),
    outcome: jsonb("outcome").$type<JsonValue>(),
    startedAt: timestamptzMs("started_at"),
    finishedAt: timestamptzMs("finished_at"),
  },
  (t) => [primaryKey({ columns: [t.runId, t.nodeId] })],
);

/** A finding about an entity, from a run's step or from a person; only a person's may lack its source URL. */
export const evidence = pgTable(
  "evidence",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    entityType: text("entity_type").$type<EntityType>().notNull(),
    entityId: uuid("entity_id").notNull(),
    kind: text("kind").notNull(),
    value: jsonb("value").$type<JsonValue>().notNull(),
    sourceUrl: text("source_url"),
    sourceQuote: text("source_quote"),
    seenAt: timestamptzMs("seen_at").notNull(),
    sourceKind: text("source_kind").$type<EvidenceSourceKind>().notNull(),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    nodeId: text("node_id"),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    flagged: boolean("flagged").notNull().default(false),
    createdAt: timestamptzMs("created_at").notNull().defaultNow(),
  },
  (t) => [
    index("evidence_entity_kind_seen_idx").on(t.entityType, t.entityId, t.kind, desc(t.seenAt)),
    index("evidence_run_node_idx").on(t.runId, t.nodeId),
    check("evidence_step_cited", sql`${t.sourceKind} = 'user' OR ${t.sourceUrl} IS NOT NULL`),
  ],
);

/** A company's score for one service as one run's rank and readiness nodes wrote it; rows are only inserted. */
export const readiness = pgTable(
  "readiness",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    score: integer("score").notNull(),
    disqualified: boolean("disqualified").notNull(),
    runId: uuid("run_id").references(() => runs.id, { onDelete: "set null" }),
    nodeId: text("node_id").notNull(),
    detail: jsonb("detail").$type<ReadinessDetail>().notNull(),
    createdAt: timestamptzMs("created_at").notNull().defaultNow(),
  },
  (t) => [
    check("readiness_score_range", sql`${t.score} BETWEEN 0 AND 100`),
    index("readiness_company_service_created_idx").on(t.companyId, t.serviceId, desc(t.createdAt)),
  ],
);
