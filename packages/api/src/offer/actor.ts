/** Who made an offer write and through what: `via` is "web" for the session API, else the MCP token's name. */
export interface Actor {
  userId: string;
  via: string;
}

export const WEB_VIA = "web";

/** An edit refused because the row moved past the `basedOn` it was made from. */
export type ChangedSince = {
  error: "changed_since";
  by: { id: string; name: string } | null;
  at: string;
  via: string | null;
};
