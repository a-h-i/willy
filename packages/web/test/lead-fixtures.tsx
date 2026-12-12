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

export const detail = (overrides: Record<string, unknown> = {}) => ({
  company: {
    id: ID,
    domain: "loman.example",
    name: "Loman Logistics",
    firstSeenAt: "2026-11-18T12:00:00.000Z",
    lastSeenAt: AT,
    foundBy: [],
  },
  status: "ready",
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
  active: true,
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

const EVIDENCE_ID = "8a1c2b0e-1d6a-4a7e-9a55-0d0c2f4b0001";

export const evidenceOf = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: `${EVIDENCE_ID.slice(0, -4)}${String(n).padStart(4, "0")}`,
  ref: `ref${n}`,
  kind: "page",
  url: `https://loman.example/page-${n}`,
  title: `Page ${n}`,
  quote: null,
  flagged: false,
  ...overrides,
});

/** One service's row of a lead's readiness, the shape `GET /leads/{id}/readiness` returns. */
export const serviceFit = (overrides: Record<string, unknown> = {}) => ({
  service: { slug: "devops", name: "DevOps" },
  score: 72,
  disqualified: false,
  createdAt: "2026-12-01T09:30:00.000Z",
  detail: {
    pipeline: { id: crypto.randomUUID(), name: "Fit and readiness", version: 3 },
    weights: { fit: 0.7, rules: 0.3 },
    fitScore: 67,
    rulePoints: 20,
    hits: [],
    fit: {
      service: "devops",
      url: "https://loman.example",
      rationale: [],
      disqualifiers: [],
      ratings: {},
    },
    citations: [],
    service: {
      targetSignals: ["Runs Kubernetes in production", "Hiring platform engineers"],
      disqualifiers: [],
    },
  },
  evidence: [],
  ...overrides,
});

type LogPageFixture = { items: unknown[]; nextCursor: string | null; entryCount?: number };
type FilesPageFixture = { items: unknown[]; nextCursor: string | null; total?: number };

export function fakeLead(
  responses: unknown[],
  log: LogPageFixture[] = [{ items: [], nextCursor: null }],
  files: FilesPageFixture[] = [{ items: [], nextCursor: null }],
  readiness: unknown[] = [{ services: [] }],
) {
  let readinessCall = 0;
  let call = 0;
  let logCall = 0;
  let filesCall = 0;
  return {
    leads: {
      ":companyId": {
        $get: mock(async () => reply(200, responses[Math.min(call++, responses.length - 1)])),
        readiness: {
          $get: mock(async () =>
            reply(200, readiness[Math.min(readinessCall++, readiness.length - 1)]),
          ),
        },
        contacts: {
          $get: mock(async () => reply(200, { contacts: [], hidden: [], peopleSearchUrl: null })),
          $post: mock(async (_request?: unknown) => reply(201, {})),
        },
        drafts: {
          $get: mock(async () => reply(200, [])),
          $post: mock(async (_request?: unknown) => reply(201, {})),
          versions: { $get: mock(async () => reply(200, { items: [], nextCursor: null })) },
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
      },
    },
    entities: {
      ":type": {
        ":id": {
          runs: { $get: mock(async (_request?: unknown) => reply(200, [])) },
          evidence: { $post: mock(async (_request?: unknown) => reply(201, { evidenceId: ID })) },
        },
      },
      company: {
        ":id": { facts: { $get: mock(async (_request?: unknown) => reply(200, { facts: [] })) } },
      },
    },
    evidence: {
      ":id": {
        flag: {
          $put: mock(async (_request?: unknown) => reply(204)),
          $delete: mock(async (_request?: unknown) => reply(204)),
        },
      },
    },
    pipelines: {
      $get: mock(async () => reply(200, [])),
      ":id": { runs: { $post: mock(async (_request?: unknown) => reply(201, { runId: ID })) } },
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
          oidc={null}
          passwordLogin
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
