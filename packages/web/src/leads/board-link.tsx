import { Link } from "@tanstack/react-router";
import type { ComponentProps } from "react";
import type { LeadsSearch } from "../routes/leads";

let remembered: LeadsSearch = {};

/** Keeps the Leads page's filters for the links back to it. */
export function rememberBoardSearch(search: LeadsSearch) {
  remembered = {
    ...(search.sources?.length ? { sources: search.sources } : {}),
    ...(search.cutoff !== undefined ? { cutoff: search.cutoff } : {}),
  };
}

/** A link to the Leads page that keeps the filters it was last shown with. */
export function BoardLink(props: Omit<ComponentProps<"a">, "href" | "ref">) {
  return <Link {...props} to="/" search={remembered} />;
}
