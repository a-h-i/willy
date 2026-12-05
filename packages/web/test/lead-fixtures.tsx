import { jest, mock } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  RouterProvider,
} from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import type { ApiClient } from "../src/api";
import { AuthProvider } from "../src/auth/use-auth";
import { ClientProvider } from "../src/client-context";
import { type Uploader, UploaderProvider } from "../src/lead/upload";
import { StatusChangeProvider } from "../src/leads/status-change";
import { type Live, LiveContext } from "../src/live/subscriptions";
import { LeadView } from "../src/routes/lead";
import { reply, TEST_USER } from "./helpers";

export const ID = "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b8a11";
export const DAY = 86_400_000;
export const AT = "2026-11-20T10:00:00.000Z";
export const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();

/** A UUID derived from `text`, so a fixture's ids pass the payload schemas. */
const uuidOf = (text: string) =>
  `00000000-0000-4000-8000-${[...text]
    .map((c) => c.charCodeAt(0).toString(16))
    .join("")
    .padStart(12, "0")
    .slice(-12)}`;

export const hosting = {
  type: "hosting",
  step: "http",
  url: "https://loman.example/",
  observedAt: AT,
  strength: "strong",
  evidence: "Server: Vercel",
  value: { provider: "Vercel", host: "loman.example" },
};

export const signalCitation = (overrides: Record<string, unknown> = {}) => ({
  source: "signal",
  key: "hosting:vercel|loman.example",
  signal: hosting,
  firstSeenAt: AT,
  flagged: false,
  ...overrides,
});

/** A lead's fit for one service; `rulesPass`, `ranks`, the service and `history` go on the entry, the rest on its latest fit. */
export const fit = (overrides: Record<string, unknown> = {}) => {
  const {
    serviceSlug = "devops",
    serviceName = "DevOps",
    rulesPass = true,
    ranks = true,
    history = 2,
    ...rest
  } = overrides;
  return {
    serviceSlug,
    serviceName,
    total: (history as number) + 1,
    rulesPass,
    ranks,
    latest: {
      id: uuidOf(`${serviceSlug}-${(rest.seq as number | undefined) ?? 1}`),
      seq: 1,
      serviceSlug,
      serviceName,
      createdAt: AT,
      trigger: "first",
      score: 80,
      adjustedScore: 80,
      citationsHeld: 2,
      citationsTotal: 3,
      rationale: [{ text: "Hosts on Vercel.", citations: [signalCitation()], uncited: false }],
      disqualifiers: [],
      ratings: null,
      rules: null,
      ruleScore: 30,
      industries: [],
      contactedAt: [],
      model: "qwen3",
      lane: "local_llm",
      promptVersion: "1",
      promptHash: "0000000000000000",
      workerBuild: "0.1.0",
      apiBuild: "0.1.0",
      research: { state: "none" },
      ...rest,
    },
  };
};

/** A service's fits, newest first, as `count` snapshots whose seq falls from `count`; `each` overrides one by its position. */
export const fitSnapshots = (
  count: number,
  each: (index: number) => Record<string, unknown> = () => ({}),
  slug = "devops",
) =>
  Array.from({ length: count }, (_, i) => {
    const seq = count - i;
    const at = new Date(Date.parse(AT) - i * DAY).toISOString();
    return fit({
      serviceSlug: slug,
      createdAt: at,
      seq,
      score: 80 - i,
      adjustedScore: 80 - i,
      rationale: [{ text: `Reason ${seq}.`, citations: [], uncited: true }],
      ...each(i),
    }).latest;
  });

/** A lead whose service has `count` fits, the newest as its latest. */
export const leadWithFits = (snapshots: ReturnType<typeof fitSnapshots>, slug = "devops") => {
  const entry = fit({ serviceSlug: slug, history: snapshots.length - 1 });
  return detail({ fits: [{ ...entry, latest: snapshots[0] }] });
};

export const detail = (overrides: Record<string, unknown> = {}) => ({
  company: {
    id: ID,
    domain: "loman.example",
    name: "Loman Logistics",
    firstSeenAt: "2026-11-18T12:00:00.000Z",
    lastSeenAt: AT,
    lastEnrichedAt: AT,
    sources: [],
    signals: [{ step: "http", signals: [hosting] }],
    pages: [],
  },
  facts: {},
  status: "ready",
  statusReason: null,
  statusAt: ago(2),
  prospect: true,
  userActed: false,
  probablyCold: false,
  probablyColdDays: 21,
  lifecycle: [
    { status: "new", days: 3, current: false },
    { status: "ready", days: 2, current: true },
  ],
  pitched: [],
  score: 80,
  topService: { slug: "devops", name: "DevOps", fitScore: 80 },
  breakdown: [{ name: "source", value: 0.5, reason: "YC directory 0.5" }],
  qualifyCutoff: 50,
  fits: [fit()],
  research: { state: "none" },
  evaluations: [],
  industries: [],
  flagCounts: { hosting: 2 },
  activeFitJobs: [],
  evaluationPending: false,
  evaluationRetryAt: null,
  ...overrides,
});

export const contactedLead = (overrides: Record<string, unknown> = {}) =>
  detail({
    status: "contacted",
    statusAt: ago(8),
    prospect: false,
    pitched: [{ slug: "devops", name: "DevOps" }],
    lifecycle: [
      { status: "new", days: 3, current: false },
      { status: "ready", days: 2, current: false },
      { status: "contacted", days: 8, current: true },
    ],
    ...overrides,
  });

export const service = (slug: string, name: string) => ({
  slug,
  name,
  pitch: "",
  priceNotes: "",
  targetSignals: [],
  disqualifiers: [],
  priorityWeight: 1,
  active: true,
  rules: [],
  llmThreshold: 25,
});

/** A status line of the log. */
export const status = (overrides: Record<string, unknown> = {}) => {
  const transition = {
    id: crypto.randomUUID(),
    from: null,
    to: "ready",
    actor: "willy",
    reason: null,
    verdict: null,
    reset: false,
    services: [],
    at: AT,
    by: null,
    ...overrides,
  };
  return { kind: "status", at: transition.at, transition };
};

/** A user entry of the log. */
export const note = (overrides: Record<string, unknown> = {}) => {
  const entry = {
    id: crypto.randomUUID(),
    text: "Called the CTO.",
    author: { id: crypto.randomUUID(), name: "Linda Loman" },
    createdAt: AT,
    attachments: [],
    ...overrides,
  };
  return { kind: "entry", at: entry.createdAt, entry };
};

export const file = (overrides: Record<string, unknown> = {}) => ({
  id: crypto.randomUUID(),
  entryId: null,
  filename: "trust-page.png",
  contentType: "image/png",
  size: 1_258_291,
  createdAt: AT,
  preview: "image",
  inline: true,
  ...overrides,
});

type LogPageFixture = { items: unknown[]; nextCursor: string | null; entryCount?: number };
type FilesPageFixture = { items: unknown[]; nextCursor: string | null; total?: number };

export function fakeLead(
  responses: unknown[],
  log: LogPageFixture[] = [{ items: [], nextCursor: null }],
  files: FilesPageFixture[] = [{ items: [], nextCursor: null }],
  history: Record<string, unknown[]> = {},
) {
  let call = 0;
  let logCall = 0;
  let filesCall = 0;
  return {
    leads: {
      ":companyId": {
        $get: mock(async () => reply(200, responses[Math.min(call++, responses.length - 1)])),
        flags: { $post: mock(async () => reply(204)) },
        contacts: {
          $get: mock(async () => reply(200, { contacts: [], hidden: [], peopleSearchUrl: null })),
          $post: mock(async (_request?: unknown) => reply(201, {})),
        },
        drafts: {
          $get: mock(async () => reply(200, { suggested: [], noLongerSuggested: [] })),
          $post: mock(async (_request?: unknown) => reply(201, {})),
          versions: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
        },
        fits: {
          ":serviceSlug": {
            $get: mock(
              async (request: {
                param: { serviceSlug: string };
                query: Record<string, string>;
              }) => {
                const { serviceSlug } = request.param;
                const lead = responses[0] as { fits: { serviceSlug: string; latest: unknown }[] };
                const items =
                  history[serviceSlug] ??
                  lead.fits.filter((f) => f.serviceSlug === serviceSlug).map((f) => f.latest);
                const offset = Number(request.query.offset ?? 0);
                const limit = Number(request.query.limit ?? 20);
                return reply(200, {
                  total: items.length,
                  offset,
                  items: items.slice(offset, offset + limit),
                });
              },
            ),
          },
        },
        log: {
          $get: mock(async () => {
            const page = log[Math.min(logCall++, log.length - 1)] as LogPageFixture;
            const entryCount =
              page.entryCount ??
              page.items.filter((i) => (i as { kind: string }).kind === "entry").length;
            return reply(200, { ...page, entryCount });
          }),
        },
        entries: {
          $post: mock(async (_request?: unknown) => reply(201, note().entry)),
          ":entryId": { $delete: mock(async () => reply(204)) },
        },
        attachments: {
          $get: mock(async (_request?: unknown) => {
            const page = files[Math.min(filesCall++, files.length - 1)] as FilesPageFixture;
            return reply(200, { ...page, total: page.total ?? page.items.length });
          }),
          $post: mock(async (_request?: unknown) => {
            const id = crypto.randomUUID();
            return reply(201, {
              id,
              uploadUrl: `https://store.example/put/${id}`,
              expiresAt: "2026-12-02T10:10:00.000Z",
            });
          }),
          ":id": { $delete: mock(async (_request?: unknown) => reply(204)) },
        },
        transitions: { $post: mock(async () => reply(201, {})) },
        requalify: { $post: mock(async () => reply(200, { queued: 1, skipped: [] })) },
      },
    },
    companies: {
      ":id": { enrich: { $post: mock(async () => reply(202, { queued: true })) } },
    },
    services: {
      $get: mock(async () =>
        reply(200, [service("devops", "DevOps"), service("web", "Web performance")]),
      ),
    },
  };
}

export function renderLead(
  fake: object,
  search = "",
  {
    attachments = true,
    uploader,
    leaveLink = false,
    live,
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  }: {
    attachments?: boolean;
    uploader?: Uploader;
    leaveLink?: boolean;
    live?: Live;
    queryClient?: QueryClient;
  } = {},
) {
  const root = createRootRoute({
    component: () => (
      <>
        <LeadView id={ID} />
        {leaveLink && <Link to="/">Leave the lead</Link>}
      </>
    ),
  });
  const leads = createRoute({ getParentRoute: () => root, path: "/leads/$id" });
  const home = createRoute({ getParentRoute: () => root, path: "/leads" });
  const router = createRouter({
    routeTree: root.addChildren([leads, home]),
    history: createMemoryHistory({ initialEntries: [`/leads/${ID}${search}`] }),
  });
  const screen = (
    <StatusChangeProvider>
      <RouterProvider router={router} />
    </StatusChangeProvider>
  );
  return render(
    <QueryClientProvider client={queryClient}>
      <ClientProvider client={fake as ApiClient}>
        <AuthProvider
          user={TEST_USER}
          attachments={attachments}
          signOut={async () => {}}
          locked={false}
        >
          <UploaderProvider uploader={uploader ?? (async () => {})}>
            {live ? <LiveContext.Provider value={live}>{screen}</LiveContext.Provider> : screen}
          </UploaderProvider>
        </AuthProvider>
      </ClientProvider>
    </QueryClientProvider>,
  );
}

/** Runs `body` with fake timers and the `advance` that moves them; testing-library follows them through `globalThis.jest`. */
export async function withFakeTimers(
  body: (advance: (ms: number) => Promise<void>) => Promise<void>,
) {
  const scope = globalThis as { jest?: typeof jest };
  jest.useFakeTimers();
  scope.jest = jest;
  try {
    await body((ms) =>
      act(async () => {
        jest.advanceTimersByTime(ms);
      }),
    );
  } finally {
    delete scope.jest;
    cleanup();
    act(() => {
      jest.runOnlyPendingTimers();
    });
    jest.useRealTimers();
  }
}
