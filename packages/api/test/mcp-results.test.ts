import { beforeEach, describe, expect, test } from "bun:test";
import type { Db } from "../src/db/client";
import { companies } from "../src/db/schema";
import { resolveLeads } from "../src/mcp/leads";
import {
  type BudgetCut,
  guardBudget,
  type OverBudget,
  RESULT_BUDGET,
  type Truncation,
} from "../src/mcp/results";
import { captureLogs, testApp } from "./helpers";

type Bundle = { notes: string[]; leads: string[]; truncated?: (Truncation | OverBudget)[] };

const shortenNotes: BudgetCut<Bundle> = (result) => {
  if (result.notes.every((n) => n.length <= 10)) return null;
  result.notes = result.notes.map((n) => n.slice(0, 10));
  return { what: "notes", shown: result.notes.length, total: result.notes.length, rest: "full" };
};

const total = 5;
const dropLastLead: BudgetCut<Bundle> = (result) => {
  if (result.leads.length <= 1) return null;
  result.leads.pop();
  const shown = result.leads.length;
  return { what: "leads", shown, total, rest: `leads ${shown + 1}..${total}` };
};

describe("guardBudget", () => {
  test("a result over the budget is cut in order and each cut is named once in truncated", () => {
    const lead = "x".repeat(12_000);
    const result: Bundle = { notes: ["n".repeat(5_000)], leads: Array(total).fill(lead) };

    guardBudget(result, [shortenNotes, dropLastLead]);

    expect(JSON.stringify(result).length).toBeLessThanOrEqual(RESULT_BUDGET);
    expect(result.leads).toHaveLength(3);
    expect(result.truncated).toEqual([
      { what: "notes", shown: 1, total: 1, rest: "full" },
      { what: "leads", shown: 3, total: 5, rest: "leads 4..5" },
    ]);
  });

  test("a result the cuts cannot bring under the budget says so in truncated and logs an error", () => {
    const logs = captureLogs("debug");
    const result: Bundle = { notes: [], leads: ["x".repeat(45_000)] };

    guardBudget(result, [shortenNotes, dropLastLead], logs.logger);

    const size = JSON.stringify({ notes: [], leads: result.leads }).length;
    expect(result.truncated).toEqual([
      {
        what: "over_budget",
        chars: size,
        budget: RESULT_BUDGET,
        rest: "ask for fewer items in one call",
      },
    ]);
    expect(logs.records()).toMatchObject([
      { level: 50, msg: "mcp result over budget", chars: size },
    ]);
  });

  test("a result within the budget is left as it is", () => {
    const result: Bundle = { notes: ["a long note here"], leads: ["a", "b"] };

    guardBudget(result, [shortenNotes, dropLastLead]);

    expect(result).toEqual({ notes: ["a long note here"], leads: ["a", "b"] });
  });
});

describe("resolveLeads", () => {
  let db: Db;

  beforeEach(async () => {
    ({ db } = await testApp());
  });

  test("a lead id resolves by company id or by domain in any case, and an unknown one is null", async () => {
    const [acme] = await db
      .insert(companies)
      .values({ domain: "acme.example", name: "Acme" })
      .returning();
    if (!acme) throw new Error("company insert failed");
    const lead = { companyId: acme.id, domain: "acme.example", name: "Acme" };
    const byId = acme.id.toUpperCase();
    const missing = crypto.randomUUID();
    const ids = [byId, "WWW.Acme.Example", missing, "globex.example"];

    const resolved = await resolveLeads(db, ids);

    expect([...resolved.entries()]).toEqual([
      [byId, lead],
      ["WWW.Acme.Example", lead],
      [missing, null],
      ["globex.example", null],
    ]);
  });
});
