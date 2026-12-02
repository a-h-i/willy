import { Link } from "@tanstack/react-router";
import type { Me } from "@willy/shared";
import { Activity, ChartLine, List, type LucideIcon, SlidersVertical } from "lucide-react";
import { LogoTile } from "./logo-tile";
import { Tooltip } from "./tooltip";

export type RailPage = "leads" | "system" | "settings";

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
  to: "/" | "/system" | "/settings";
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

/** The first letters of the first and last word of a name. */
function initials(name: string): string {
  const words = name.trim().split(/\s+/);
  const letters = [words[0], words.length > 1 ? words.at(-1) : undefined];
  return letters
    .map((word) => (word ? [...word][0] : ""))
    .join("")
    .toUpperCase();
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

/** The icon rail: the wordmark tile, Leads, System, Insights, and the user and Settings at the foot. */
export function NavRail({ current, user }: { current?: RailPage; user: Me }) {
  return (
    <nav
      aria-label="Main"
      className="sticky top-6 flex h-[calc(100dvh-2*var(--space-6))] w-16 shrink-0 flex-col items-center gap-2 rounded-lg bg-sunken py-3 max-[720px]:static max-[720px]:h-auto max-[720px]:w-full max-[720px]:flex-row max-[720px]:px-3 max-[720px]:py-2.5"
    >
      <LogoTile className="mb-3 max-[720px]:mr-3 max-[720px]:mb-0" />
      <RailLink to="/" label="Leads" icon={List} current={current === "leads"} />
      <RailLink to="/system" label="System" icon={Activity} current={current === "system"} />
      <Tooltip label="Insights arrive in a later version" side="right">
        <button
          type="button"
          aria-label="Insights"
          aria-disabled="true"
          className={`${ITEM} cursor-not-allowed text-ink-muted opacity-45`}
        >
          <RailIcon icon={ChartLine} />
        </button>
      </Tooltip>
      <span aria-hidden className="flex-1 max-[720px]:hidden" />
      <UserTile user={user} />
      <RailLink
        to="/settings"
        label="Settings"
        icon={SlidersVertical}
        current={current === "settings"}
      />
    </nav>
  );
}
