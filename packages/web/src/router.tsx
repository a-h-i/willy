import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  lazyRouteComponent,
  Navigate,
  Outlet,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { Compass } from "lucide-react";
import { parseApprovalsSearch } from "./approvals/search";
import { AuthGate } from "./auth/auth-gate";
import { useAuth } from "./auth/use-auth";
import { parseInsightsSearch } from "./insights/search";
import { StatusChangeProvider } from "./leads/status-change";
import { LiveProvider } from "./live/provider";
import { parsePipelineSearch } from "./pipelines/search";
import { LeadsScreen, parseLeadsSearch } from "./routes/leads";
import { parseSection, type SettingsSection } from "./routes/settings-sections";
import { buttonClass } from "./ui/button";
import { Card } from "./ui/card";
import { EmptyState } from "./ui/empty-state";
import { NavRail, type RailPage } from "./ui/nav-rail";
import { TooltipProvider } from "./ui/tooltip";

function railPage(pathname: string): RailPage | undefined {
  if (pathname === "/" || pathname.startsWith("/leads/")) return "leads";
  if (pathname === "/pipelines" || pathname.startsWith("/pipelines/")) return "pipelines";
  if (pathname === "/approvals") return "approvals";
  if (pathname === "/offer") return "offer";
  if (pathname === "/system") return "system";
  if (pathname === "/insights") return "insights";
  if (pathname === "/settings") return "settings";
  return undefined;
}

function Shell() {
  const { user } = useAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <LiveProvider>
      <TooltipProvider>
        <StatusChangeProvider>
          <div className="flex min-h-dvh flex-wrap items-start gap-6 bg-surface p-6 font-sans text-ink">
            <NavRail current={railPage(pathname)} user={user} />
            <main className="min-w-0 flex-[999_1_560px]">
              <Outlet />
            </main>
          </div>
        </StatusChangeProvider>
      </TooltipProvider>
    </LiveProvider>
  );
}

function NotFound() {
  return (
    <Card className="max-w-md">
      <EmptyState
        icon={Compass}
        heading="h1"
        title="Nothing lives at this address."
        hint="The page may have moved. Leads is where the work is."
        action={
          <Link to="/" className={buttonClass("default", "sm")}>
            Go to Leads
          </Link>
        }
      />
    </Card>
  );
}

function Root() {
  return (
    <AuthGate>
      <Shell />
    </AuthGate>
  );
}

const rootRoute = createRootRoute({ component: Root, notFoundComponent: NotFound });
const leadsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  validateSearch: parseLeadsSearch,
  component: LeadsScreen,
});
const leadRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/leads/$id",
  component: lazyRouteComponent(() => import("./routes/lead"), "LeadScreen"),
});
const pipelinesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipelines",
  component: lazyRouteComponent(() => import("./routes/pipelines"), "PipelinesScreen"),
});
const pipelineRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipelines/$id",
  validateSearch: parsePipelineSearch,
  component: lazyRouteComponent(() => import("./routes/pipelines"), "PipelineScreen"),
});
const pipelineNewRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipelines/new",
  component: lazyRouteComponent(() => import("./routes/pipeline-editor"), "PipelineNewScreen"),
});
const pipelineEditRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/pipelines/$id/edit",
  component: lazyRouteComponent(() => import("./routes/pipeline-editor"), "PipelineEditScreen"),
});
const approvalsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/approvals",
  validateSearch: parseApprovalsSearch,
  component: lazyRouteComponent(() => import("./routes/approvals"), "ApprovalsScreen"),
});
const offerRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/offer",
  component: lazyRouteComponent(() => import("./routes/offer"), "OfferScreen"),
});
const systemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/system",
  component: lazyRouteComponent(() => import("./routes/system"), "SystemScreen"),
});
const insightsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/insights",
  validateSearch: parseInsightsSearch,
  component: lazyRouteComponent(() => import("./routes/insights"), "InsightsScreen"),
});
const signInRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sign-in",
  component: () => <Navigate to="/" replace />,
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  validateSearch: (
    search: Record<string, unknown>,
  ): { section?: SettingsSection | "services" | undefined } => ({
    section: search.section === "services" ? "services" : parseSection(search.section),
  }),
  beforeLoad: ({ search }) => {
    if (search.section === "services") throw redirect({ to: "/offer", replace: true });
  },
  component: lazyRouteComponent(() => import("./routes/settings"), "SettingsScreen"),
});

export const routeTree = rootRoute.addChildren([
  leadsRoute,
  leadRoute,
  pipelinesRoute,
  pipelineRoute,
  pipelineNewRoute,
  pipelineEditRoute,
  approvalsRoute,
  offerRoute,
  systemRoute,
  insightsRoute,
  settingsRoute,
  signInRoute,
]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
