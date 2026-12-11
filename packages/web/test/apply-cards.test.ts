import { expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import type { LeadCard } from "@willy/shared";
import { LEAD_KEYS } from "../src/leads/lead-keys";
import { applyCards } from "../src/live/board";

const card = (over: Partial<LeadCard>): LeadCard => ({
  companyId: "6f1c2b0e-1d6a-4a7e-9a55-0d0c2f4b9c01",
  name: "Loman",
  domain: "loman.example",
  status: "new",
  statusAt: "2026-11-01T10:00:00.000Z",
  readyAt: "2026-12-01T10:00:00.000Z",
  lastActivityAt: "2026-11-01T10:00:00.000Z",
  prospect: true,
  probablyCold: false,
  pitched: [],
  firstFoundBy: null,
  otherFoundBy: 0,
  latestEntry: null,
  readiness: [{ service: { slug: "audit", name: "Audit" }, score: 90, disqualified: false }],
  ...over,
});

const key = LEAD_KEYS.ready("", { cutoff: 80, foundBy: [] });
const read = (client: QueryClient) =>
  (client.getQueryData(key) as { pages: { items: LeadCard[] }[] }).pages[0]?.items[0] as LeadCard;

test("a replaced Ready card keeps the Ready moment its list read while its status holds", () => {
  const client = new QueryClient();
  client.setQueryData(key, {
    pages: [{ items: [card({ readyAt: "2026-12-01T10:00:00.000Z" })], nextCursor: null }],
    pageParams: [null],
  });
  applyCards(
    client,
    { cards: [card({ name: "Renamed", readyAt: "2026-11-02T10:00:00.000Z" })], removed: [] },
    "2026-12-02T10:00:00.000Z",
  );
  expect(read(client)).toMatchObject({ name: "Renamed", readyAt: "2026-12-01T10:00:00.000Z" });
});
