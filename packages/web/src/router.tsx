import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  lazyRouteComponent,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { Compass } from "lucide-react";
import type { ComponentType } from "react";
import { StatusChangeProvider } from "./leads/status-change";
import { LeadsScreen } from "./routes/leads";
import { buttonClass } from "./ui/button";
import { Card } from "./ui/card";
import { EmptyState } from "./ui/empty-state";
import { NavRail, type RailPage } from "./ui/nav-rail";
import { TooltipProvider } from "./ui/tooltip";

function railPage(pathname: string): RailPage | undefined {
  if (pathname === "/" || pathname.startsWith("/leads/")) return "leads";
  if (pathname === "/system") return "system";
  if (pathname === "/settings") return "settings";
  return undefined;
}

function Shell() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  return (
    <TooltipProvider>
      <StatusChangeProvider>
        <div className="flex min-h-dvh flex-wrap items-start gap-6 bg-surface p-6 font-sans text-ink">
          <NavRail current={railPage(pathname)} />
          <main className="min-w-0 flex-[999_1_560px]">
            <Outlet />
          </main>
        </div>
      </StatusChangeProvider>
    </TooltipProvider>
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

/** A milestone 1–3 screen under its page title, on the token-coloured legacy stylesheet. */
function legacy(title: string, Screen: ComponentType) {
  return function LegacyScreen() {
    return (
      <div className="flex flex-col gap-6">
        <h1 className="m-0 text-display">{title}</h1>
        <div className="legacy">
          <Screen />
        </div>
      </div>
    );
  };
}

const rootRoute = createRootRoute({ component: Shell, notFoundComponent: NotFound });
const leadsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  component: LeadsScreen,
});
const leadRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/leads/$id",
  validateSearch: (search: Record<string, unknown>): { cite?: string } =>
    typeof search.cite === "string" ? { cite: search.cite } : {},
  component: legacy(
    "Lead",
    lazyRouteComponent(() => import("./routes/lead"), "LeadScreen"),
  ),
});
const systemRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/system",
  component: legacy(
    "System",
    lazyRouteComponent(() => import("./routes/workers"), "WorkersScreen"),
  ),
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/settings",
  component: lazyRouteComponent(() => import("./routes/settings"), "SettingsScreen"),
});

export const routeTree = rootRoute.addChildren([leadsRoute, leadRoute, systemRoute, settingsRoute]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
