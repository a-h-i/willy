import type {
  BasePrompt,
  BriefSource,
  CandidateFacts,
  CloudArea,
  CloudProvider,
  ContactRole,
  ContactUrl,
  DraftChannels,
  EmailSource,
  EnrichStep,
  Factor,
  Filters,
  FitSnapshot,
  FlowNode,
  IssueLevel,
  IssueSource,
  KeywordOrigin,
  LeadStatus,
  LeaseLlm,
  PageKind,
  PageSource,
  RatingLevel,
  ResearchUsage,
  RobotsResult,
  Rule,
  RuleFitReason,
  RuleMatch,
  RuleMiss,
  SearchPurpose,
  SessionLane,
  Signal,
  SignalStrength,
  SourceConfig,
  SourceKind,
  TransitionActor,
  UserStatus,
  Verdict,
  Why,
} from "@willy/shared";
import { desc, sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  cidr,
  doublePrecision,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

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
    prompts: jsonb("prompts").$type<BasePrompt[]>().notNull(),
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
    leasedBySession: uuid("leased_by_session").references(() => workerSessions.id, {
      onDelete: "set null",
    }),
    priority: integer("priority").notNull().default(0),
    result: jsonb("result"),
    lastError: text("last_error"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    updatedAt: timestamptz("updated_at").notNull().defaultNow(),
    /** The flow node a step job runs for. */
    flowNode: text("flow_node"),
    /** The company a step job runs for; no foreign key, a deleted company's step lands without effect. */
    companyId: uuid("company_id"),
    /** What the latest lease's prompt was built with; set by each claim, null when it leased no fit. */
    leaseLlm: jsonb("lease_llm").$type<LeaseLlm>(),
    /** Hex SHA-256 of the prompt the latest lease handed out. */
    leasePromptSha256: text("lease_prompt_sha256"),
  },
  (t) => [
    index("jobs_status_priority_run_after_idx").on(t.status, desc(t.priority), t.runAfter),
    uniqueIndex("jobs_active_idempotency_key_idx")
      .on(t.idempotencyKey)
      .where(sql`${t.status} IN ('queued', 'leased')`),
    index("jobs_leased_by_session_idx")
      .on(t.leasedBySession)
      .where(sql`${t.leasedBySession} IS NOT NULL`),
    index("jobs_company_active_idx")
      .on(t.companyId)
      .where(sql`${t.status} IN ('queued', 'leased')`),
    index("jobs_cloud_ranges_created_idx").on(t.createdAt).where(sql`${t.type} = 'cloud_ranges'`),
    index("jobs_embed_failed_idx")
      .on(t.updatedAt)
      .where(sql`${t.type} = 'embed_texts' AND ${t.status} = 'failed'`),
    index("jobs_research_failed_idx")
      .on(t.updatedAt)
      .where(sql`${t.type} = 'research' AND ${t.status} = 'failed'`),
    index("jobs_step_retention_idx")
      .on(t.updatedAt)
      .where(
        sql`${t.status} IN ('done', 'failed') AND ${t.type} IN ('feed_fetch', 'hn_search', 'web_search', 'llm_extract', 'research', 'traits') AND ${t.payload} <> '{}'::jsonb`,
      ),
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
  rules: jsonb("rules").$type<Rule[]>().notNull().default([]),
  llmThreshold: integer("llm_threshold").notNull().default(25),
  rulesUpdatedAt: timestamptz("rules_updated_at").notNull().defaultNow(),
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
    lastEnrichedAt: timestamptz("last_enriched_at"),
    enrichRequestedAt: timestamptz("enrich_requested_at"),
    sourceRunId: uuid("source_run_id").references(() => sourceRuns.id, { onDelete: "set null" }),
    mergeSeq: integer("merge_seq").notNull().default(0),
    /** Set while a manual add's first pass runs. */
    firstPassAt: timestamptz("first_pass_at"),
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
    fitId: uuid("fit_id").references(() => fits.id),
    fitSeq: bigint("fit_seq", { mode: "number" }),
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

export const droppedCandidates = pgTable(
  "dropped_candidates",
  {
    domain: text("domain").notNull(),
    sourceId: uuid("source_id")
      .notNull()
      .references(() => sources.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    facts: jsonb("facts").$type<CandidateFacts>().notNull(),
    filterVersion: integer("filter_version").notNull(),
    droppedAt: timestamptz("dropped_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.domain, t.sourceId] })],
);

export const signals = pgTable(
  "signals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    step: text("step").$type<EnrichStep>().notNull(),
    type: text("type").$type<Signal["type"]>().notNull(),
    value: jsonb("value").$type<Signal["value"]>().notNull(),
    url: text("url").notNull(),
    strength: text("strength").$type<SignalStrength>().notNull(),
    observedAt: timestamptz("observed_at").notNull().defaultNow(),
    key: text("key"),
    evidence: text("evidence"),
    jobId: uuid("job_id"),
  },
  (t) => [
    index("signals_company_step_idx").on(t.companyId, t.step),
    uniqueIndex("signals_company_step_key_idx")
      .on(t.companyId, t.step, t.key)
      .where(sql`${t.key} IS NOT NULL`),
  ],
);

export const enrichSteps = pgTable(
  "enrich_steps",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    step: text("step").$type<EnrichStep>().notNull(),
    completedAt: timestamptz("completed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.step] })],
);

export const flowResults = pgTable(
  "flow_results",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    node: text("node").$type<FlowNode>().notNull(),
    data: jsonb("data").notNull(),
    jobId: uuid("job_id"),
    landedAt: timestamptzMs("landed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.node] })],
);

export const flowRuns = pgTable("flow_runs", {
  companyId: uuid("company_id")
    .primaryKey()
    .references(() => companies.id, { onDelete: "cascade" }),
  startedAt: timestamptzMs("started_at").notNull(),
});

export const reevaluations = pgTable(
  "reevaluations",
  {
    companyId: uuid("company_id")
      .primaryKey()
      .references(() => companies.id, { onDelete: "cascade" }),
    requested: bigint("requested", { mode: "number" }).notNull().default(0),
    done: bigint("done", { mode: "number" }).notNull().default(0),
    requestedAt: timestamptzMs("requested_at").notNull(),
    evidenceAt: timestamptzMs("evidence_at"),
    /** The `requested` count of the latest mark that asked for a merge. */
    mergeAt: bigint("merge_at", { mode: "number" }),
    /** The `requested` count of the latest mark that did not hold fits. */
    fitsAt: bigint("fits_at", { mode: "number" }),
    attempts: integer("attempts").notNull().default(0),
    retryAt: timestamptzMs("retry_at"),
    lastError: text("last_error"),
  },
  (t) => [
    index("reevaluations_outstanding_idx").on(t.requestedAt).where(sql`${t.done} < ${t.requested}`),
  ],
);

export const signalFirstSeen = pgTable(
  "signal_first_seen",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    firstSeenAt: timestamptz("first_seen_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.key] })],
);

export const companyPages = pgTable(
  "company_pages",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    url: text("url").notNull(),
    kind: text("kind").$type<PageKind>().notNull(),
    text: text("text").notNull(),
    fetchedAt: timestamptz("fetched_at").notNull().defaultNow(),
    source: text("source").$type<PageSource>().notNull().default("site"),
    title: text("title"),
    snippet: text("snippet"),
    score: real("score"),
    publishedAt: timestamptzMs("published_at"),
    purpose: text("purpose").$type<SearchPurpose>(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.url] })],
);

export const leads = pgTable(
  "leads",
  {
    companyId: uuid("company_id")
      .primaryKey()
      .references(() => companies.id, { onDelete: "cascade" }),
    status: text("status").$type<LeadStatus>().notNull().default("new"),
    statusReason: text("status_reason").$type<Verdict>(),
    statusAt: timestamptzMs("status_at").notNull(),
    userActedAt: timestamptzMs("user_acted_at"),
    rulesEvaluatedAt: timestamptz("rules_evaluated_at"),
    fitsCheckedAt: timestamptz("fits_checked_at"),
    score: doublePrecision("score"),
    topServiceId: uuid("top_service_id"),
    breakdown: jsonb("breakdown").$type<Factor[]>().notNull().default([]),
    why: jsonb("why").$type<Why>(),
    rankedAt: timestamptz("ranked_at"),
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
    index("leads_ready_score_idx")
      .on(sql`(coalesce(${t.score}, -1)) DESC`, desc(t.companyId))
      .where(sql`${t.status} = 'ready'`),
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

export const ruleResults = pgTable(
  "rule_results",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    score: integer("score").notNull(),
    passed: boolean("passed").notNull(),
    disqualified: boolean("disqualified").notNull(),
    matches: jsonb("matches").$type<RuleMatch[]>().notNull(),
    misses: jsonb("misses").$type<RuleMiss[]>().notNull().default([]),
    rulesUpdatedAt: timestamptz("rules_updated_at").notNull(),
    evaluatedAt: timestamptz("evaluated_at").notNull(),
    /** Why a rules evaluation made the service pass with no current fit; null otherwise. */
    fitReason: text("fit_reason").$type<RuleFitReason>(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.serviceId] })],
);

/** A fit sentence with the stable keys of the evidence it cites. */
export interface FitSentence {
  text: string;
  citationKeys: string[];
}

/** What a cited signal, page or web source looked like when the fit was made. */
export type CitationSnapshot =
  | {
      source: "signal";
      key: string;
      type: Signal["type"];
      step: EnrichStep;
      strength: SignalStrength;
      value: Signal["value"];
      url: string;
      evidence?: string;
      observedAt: string;
      firstSeenAt: string;
    }
  | {
      source: "page";
      key: `page:${string}`;
      url: string;
      kind: PageKind;
      excerpt: string;
      fetchedAt: string;
    }
  | {
      source: "web";
      key: `web:${string}`;
      url: string;
      title: string;
      citedText: string;
      researchedAt: string;
    };

/** A fit's rating of one target signal of its service, with the keys of the evidence it cites. */
export interface FitRatingRow {
  target: string;
  evidence: RatingLevel;
  citationKeys: string[];
}

export const fits = pgTable(
  "fits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "cascade" }),
    score: integer("score").notNull(),
    rationale: jsonb("rationale").$type<FitSentence[]>().notNull(),
    disqualifiers: jsonb("disqualifiers").$type<FitSentence[]>().notNull(),
    citations: jsonb("citations").$type<CitationSnapshot[]>().notNull(),
    ruleScore: integer("rule_score").notNull(),
    provider: text("provider").notNull().default("ollama"),
    model: text("model").notNull(),
    fragments: jsonb("fragments").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    promptVersion: text("prompt_version").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
    supersededAt: timestamptz("superseded_at"),
    staleAt: timestamptzMs("stale_at"),
    ratings: jsonb("ratings").$type<FitRatingRow[]>(),
    /** Orders a service's fits by when they landed. */
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
    snapshot: jsonb("snapshot").$type<FitSnapshot>().notNull(),
    /** The company's merge count the fit's dossier was built on; null when unknown. */
    mergeSeq: integer("merge_seq"),
  },
  (t) => [
    uniqueIndex("fits_current_idx")
      .on(t.companyId, t.serviceId)
      .where(sql`${t.supersededAt} IS NULL`),
    index("fits_history_idx").on(t.companyId, t.serviceId, desc(t.seq)),
  ],
);

export const signalFlags = pgTable(
  "signal_flags",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    signalKey: text("signal_key").notNull(),
    signalType: text("signal_type").$type<Signal["type"]>().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.signalKey] })],
);

export type FeedbackKind = "flag" | "unflag" | "requalify" | "clear_status" | UserStatus;

export const feedbackEvents = pgTable(
  "feedback_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    kind: text("kind").$type<FeedbackKind>().notNull(),
    signalKey: text("signal_key"),
    serviceId: uuid("service_id"),
    reason: text("reason"),
    context: jsonb("context").notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (t) => [index("feedback_events_company_id_idx").on(t.companyId)],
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

export const cloudRanges = pgTable(
  "cloud_ranges",
  {
    provider: text("provider").$type<CloudProvider>().notNull(),
    region: text("region").notNull(),
    area: text("area").$type<CloudArea>().notNull(),
    service: text("service").notNull(),
    prefix: cidr("prefix").notNull(),
  },
  (t) => [index("cloud_ranges_prefix_idx").using("gist", t.prefix.op("inet_ops"))],
);

/** The apex and www addresses of a company as its latest DNS step resolved them. */
export const companyAddresses = pgTable(
  "company_addresses",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    host: text("host").notNull(),
    ip: inet("ip").notNull(),
    observedAt: timestamptzMs("observed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.companyId, t.host, t.ip] })],
);

/** The version of each provider's ranges willy holds, when it was last checked and last changed. */
export const cloudRangeState = pgTable("cloud_range_state", {
  provider: text("provider").$type<CloudProvider>().primaryKey(),
  version: text("version").notNull(),
  checkedAt: timestamptzMs("checked_at").notNull(),
  changedAt: timestamptzMs("changed_at").notNull(),
});

/** A text's vector under an embedding model; a null vector with `failed_at` is a text that model could not embed. */
export const textEmbeddings = pgTable(
  "text_embeddings",
  {
    model: text("model").notNull(),
    text: text("text").notNull(),
    embedding: vector("embedding", { dimensions: 256 }),
    failedAt: timestamptzMs("failed_at"),
    /** Recorded for a failed job rather than by the model, so it expires. */
    failedByJob: boolean("failed_by_job").notNull().default(false),
  },
  (t) => [
    primaryKey({ columns: [t.model, t.text] }),
    index("text_embeddings_failed_by_job_idx").on(t.failedAt).where(sql`${t.failedByJob}`),
  ],
);

/** The keywords the pass collected for a company, at most 30. */
export const companyKeywords = pgTable(
  "company_keywords",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    origin: text("origin").$type<KeywordOrigin>().notNull(),
    weight: real("weight").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.companyId, t.origin, t.text] }),
    index("company_keywords_text_idx").on(t.text),
  ],
);

/** The team's industry vocabulary; an archived anchor tags no company. */
export const industryAnchors = pgTable("industry_anchors", {
  id: uuid("id").primaryKey().defaultRandom(),
  key: text("key").notNull().unique(),
  label: text("label").notNull(),
  description: text("description").notNull(),
  createdAt: timestamptzMs("created_at").notNull(),
  updatedAt: timestamptzMs("updated_at").notNull(),
  archivedAt: timestamptzMs("archived_at"),
});

/** A company's live industry tags, at most three, written only by the pass. */
export const companyIndustries = pgTable(
  "company_industries",
  {
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    anchorId: uuid("anchor_id")
      .notNull()
      .references(() => industryAnchors.id),
    score: real("score").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.companyId, t.anchorId] }),
    index("company_industries_anchor_idx").on(t.anchorId),
  ],
);

/** One research attempt on a company; the latest `done` row holds its current brief. */
export const companyResearch = pgTable(
  "company_research",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    jobId: uuid("job_id").unique(),
    status: text("status").$type<"done" | "failed" | "skipped">().notNull(),
    reason: text("reason"),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    promptVersion: text("prompt_version"),
    promptHash: text("prompt_hash"),
    serviceSlugs: jsonb("service_slugs").$type<string[]>().notNull().default([]),
    brief: text("brief"),
    sources: jsonb("sources").$type<BriefSource[]>().notNull().default([]),
    usage: jsonb("usage").$type<ResearchUsage>(),
    createdAt: timestamptzMs("created_at").notNull().defaultNow(),
    startedAt: timestamptzMs("started_at"),
    finishedAt: timestamptzMs("finished_at").notNull(),
    expiresAt: timestamptzMs("expires_at"),
  },
  (t) => [index("company_research_company_finished_idx").on(t.companyId, desc(t.finishedAt))],
);
