import {
  createRootRoute,
  createRoute,
  createRouter,
  Link,
  Outlet,
  redirect,
} from "@tanstack/react-router";
import { CompaniesScreen } from "./routes/companies";
import { CompanyScreen } from "./routes/company";
import { JobsScreen } from "./routes/jobs";
import { LeadScreen } from "./routes/lead";
import { QueueScreen } from "./routes/queue";
import { ServicesScreen } from "./routes/services";
import { SourcesScreen } from "./routes/sources";
import { WorkersScreen } from "./routes/workers";

function Layout() {
  return (
    <div className="layout">
      <nav className="nav">
        <h1>willy</h1>
        <Link to="/queue">Queue</Link>
        <Link to="/companies">Companies</Link>
        <Link to="/sources">Sources</Link>
        <Link to="/services">Services</Link>
        <Link to="/workers">Workers</Link>
        <Link to="/jobs">Jobs</Link>
      </nav>
      <main className="main">
        <Outlet />
      </main>
    </div>
  );
}

const rootRoute = createRootRoute({ component: Layout });
const indexRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: () => {
    throw redirect({ to: "/queue" });
  },
});
const queueRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/queue",
  component: QueueScreen,
});
const leadRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/leads/$id",
  component: LeadScreen,
});
const companiesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/companies",
  component: CompaniesScreen,
});
const companyRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/companies/$id",
  component: CompanyScreen,
});
const servicesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/services",
  component: ServicesScreen,
});
const sourcesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/sources",
  component: SourcesScreen,
});
const workersRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/workers",
  component: WorkersScreen,
});
const jobsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/jobs",
  component: JobsScreen,
});

const routeTree = rootRoute.addChildren([
  indexRoute,
  queueRoute,
  leadRoute,
  companiesRoute,
  companyRoute,
  sourcesRoute,
  servicesRoute,
  workersRoute,
  jobsRoute,
]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
