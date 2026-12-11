import { Link, useNavigate } from "@tanstack/react-router";
import type { Me } from "@willy/shared";
import {
  Activity,
  ChartLine,
  List,
  type LucideIcon,
  Package,
  SlidersVertical,
  Stamp,
  Workflow,
} from "lucide-react";
import { initials } from "../format";
import { LiveStatus } from "../live/status";
import { LogoTile } from "./logo-tile";
import { Tooltip } from "./tooltip";

export type RailPage =
  | "leads"
  | "pipelines"
  | "approvals"
  | "offer"
  | "system"
  | "insights"
  | "settings";

const ITEM =
  "grid size-11 place-items-center rounded-[calc(var(--radius-lg)-10px)] transition-colors duration-160 ease-out";
const IDLE = "text-ink-muted hover:bg-overlay hover:text-ink";
const CURRENT = "bg-accent text-accent-ink";

function RailIcon({ icon: Icon }: { icon: LucideIcon }) {
  return <Icon aria-hidden size={20} strokeWidth={1.75} />;
}

function RailLink({
  to,
  label,
  icon,
  current,
}: {
  to: "/" | "/pipelines" | "/approvals" | "/offer" | "/system" | "/insights" | "/settings";
  label: string;
  icon: LucideIcon;
  current: boolean;
}) {
  return (
    <Tooltip label={label} side="right">
      <Link
        to={to}
        aria-label={label}
        aria-current={current ? "page" : undefined}
        className={`${ITEM} ${current ? CURRENT : IDLE}`}
      >
        <RailIcon icon={icon} />
      </Link>
    </Tooltip>
  );
}

/** The wordmark tile as a link to the Leads board; never marked current, since the Leads item is. */
function HomeMark() {
  const navigate = useNavigate();
  return (
    <a
      href="/"
      aria-label="willy home"
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
          return;
        event.preventDefault();
        void navigate({ to: "/" });
      }}
      className="mb-3 rounded-[calc(var(--radius-lg)-var(--space-3))] focus-visible:shadow-focus focus-visible:outline-none max-[720px]:mr-3 max-[720px]:mb-0"
    >
      <LogoTile />
    </a>
  );
}

/** The user's initials, linking to Settings. */
function UserTile({ user }: { user: Me }) {
  const label = `Signed in as ${user.name}`;
  return (
    <Tooltip label={label} side="right">
      <Link
        to="/settings"
        search={{ section: "account" }}
        aria-label={label}
        className={`${ITEM} bg-raised text-label text-ink no-underline hover:bg-overlay`}
      >
        {initials(user.name)}
      </Link>
    </Tooltip>
  );
}

/** The icon rail: the wordmark tile (a link home), Leads, Pipelines, Approvals, Offer, System, Insights, and the user, the live status and Settings at the foot. */
export function NavRail({ current, user }: { current?: RailPage; user: Me }) {
  return (
    <nav
      aria-label="Main"
      className="sticky top-6 flex h-[calc(100dvh-2*var(--space-6))] w-16 shrink-0 flex-col items-center gap-2 rounded-lg bg-sunken py-3 max-[720px]:static max-[720px]:h-auto max-[720px]:w-full max-[720px]:flex-row max-[720px]:px-3 max-[720px]:py-2.5"
    >
      <HomeMark />
      <RailLink to="/" label="Leads" icon={List} current={current === "leads"} />
      <RailLink
        to="/pipelines"
        label="Pipelines"
        icon={Workflow}
        current={current === "pipelines"}
      />
      <RailLink to="/approvals" label="Approvals" icon={Stamp} current={current === "approvals"} />
      <RailLink to="/offer" label="Offer" icon={Package} current={current === "offer"} />
      <RailLink to="/system" label="System" icon={Activity} current={current === "system"} />
      <RailLink to="/insights" label="Insights" icon={ChartLine} current={current === "insights"} />
      <span aria-hidden className="flex-1 max-[720px]:hidden" />
      <UserTile user={user} />
      <LiveStatus />
      <RailLink
        to="/settings"
        label="Settings"
        icon={SlidersVertical}
        current={current === "settings"}
      />
    </nav>
  );
}
