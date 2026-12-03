import type { LeaderRole, PostRole } from "@willy/shared";

const fold = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();

/** The post's role: the role of the leader the author names (case and whitespace folded), `company` for a company feed item without an author, else `unknown`. */
export function roleOf(
  author: string | undefined,
  leaders: { name: string; role: LeaderRole }[],
  companyFeed: boolean,
): PostRole {
  const name = fold(author ?? "");
  if (name === "") return companyFeed ? "company" : "unknown";
  const leader = leaders.find((l) => fold(l.name) === name);
  if (!leader) return "unknown";
  return leader.role === "other" ? "team" : leader.role;
}
