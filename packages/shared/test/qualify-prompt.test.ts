import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  buildQualifyPrompt,
  DEFAULT_LLM_OPTIONS,
  GUIDANCE_CLOSE,
  GUIDANCE_OPEN,
  QUALIFY_PROMPT_VERSION,
  qualifyOutputSchema,
  qualifyRecipe,
} from "../src";
import golden from "./fixtures/qualify-v4.json";
import { makePayload, qualifyCases } from "./qualify-prompt-cases";
import { buildQualifyPrompt as oracle, qualifyBasePrompt } from "./qualify-prompt-oracle";

const options = (numCtx: number) => ({ ...DEFAULT_LLM_OPTIONS, numCtx });
const sha = (system: string, user: string) =>
  createHash("sha256").update(`${system}\n\n${user}`).digest("hex");
const estimate = (text: string) => Math.ceil(text.length / 3.5);
const cases = qualifyCases();

describe("the qualify prompt", () => {
  test("the builder equals the M6 oracle byte for byte", () => {
    for (const c of cases) {
      const llm = { fragments: c.fragments, options: options(c.numCtx) };
      const want = oracle(c.payload, llm);
      const got = buildQualifyPrompt(c.payload, llm);
      expect([c.name, got.system, got.user]).toEqual([c.name, want.system, want.prompt]);
    }
  });

  test("the sweep covers dropped signals, shrunk excerpts and a boundary", () => {
    const user = (name: string) => {
      const c = cases.find((x) => x.name === name);
      if (!c) throw new Error(name);
      return buildQualifyPrompt(c.payload, { fragments: c.fragments, options: options(c.numCtx) })
        .user;
    };
    expect(user("ctx 8192 every droppable dropped")).toContain("# Signals\nnone\n");
    const excerpts = user("ctx 8192 excerpts at the floor")
      .split("\n")
      .filter((l) => l.startsWith("word "));
    expect(excerpts).toHaveLength(10);
    for (const e of excerpts) expect(e).toHaveLength(200);
    const kept = (name: string) =>
      user(name)
        .split("\n")
        .filter((l) => /^\[s\d+\] /.test(l)).length;
    expect(kept("boundary evidence 60 pad -1")).toBe(1);
    expect(kept("boundary evidence 60 pad +0")).toBe(0);
  });

  test("each case's output matches its recorded qualify-v4 hash", () => {
    const recorded = golden as Record<string, string>;
    const actual = Object.fromEntries(
      cases.map((c) => {
        const { system, user } = buildQualifyPrompt(c.payload, {
          fragments: c.fragments,
          options: options(c.numCtx),
        });
        return [c.name, sha(system, user)];
      }),
    );
    expect(QUALIFY_PROMPT_VERSION).toBe("qualify-v4");
    expect(actual).toEqual(recorded);
  });

  const userOf = (name: string) => {
    const c = cases.find((x) => x.name === name);
    if (!c) throw new Error(name);
    return buildQualifyPrompt(c.payload, { fragments: c.fragments, options: options(c.numCtx) })
      .user;
  };

  test("a dossier with no team size says it is unknown", () => {
    expect(userOf("no team size")).toContain(
      "Facts: {}\nTeam size: unknown; no source states it.\n",
    );
    expect(userOf("ctx 8192 signals 1 pages 0")).not.toContain("Team size:");
  });

  test("job keywords read as mentions in the posting text", () => {
    const user = userOf("job post with keywords");
    expect(user).toContain(
      '[s3] job_post {"board":"lever","title":"Senior Accountant"} (medium) mentions in posting text: ISO 27001, compliance; evidence: lever board acme, slug guessed from the name\n',
    );
    expect(user).not.toContain("keywords");
  });

  test("a job post with no keywords has no mentions", () => {
    const user = userOf("job post with empty keywords");
    expect(user).toContain(
      '[s3] job_post {"board":"lever","title":"Senior Accountant"} (medium) evidence: lever board acme, slug guessed from the name\n',
    );
    expect(user).not.toContain("mentions");
    expect(user).not.toContain("keywords");
  });

  test("the recipe is the M6 base prompt", () => {
    expect(qualifyRecipe()).toEqual(qualifyBasePrompt());
  });

  test("a worst-case dossier renders within the token budget", () => {
    const payload = makePayload({ signals: 150, pages: 8, ruleSignals: [1, 150] });
    const fragment = "Hartford ".repeat(222).slice(0, 2000);
    const { system, user } = buildQualifyPrompt(payload, {
      fragments: [fragment],
      options: options(16384),
    });
    expect(estimate(system) + estimate(user)).toBeLessThanOrEqual(16384 - 2048);
    expect(system).toContain(fragment);
    expect(user).toContain(payload.service.pitch);
  });

  test("a smaller num_ctx keeps fewer signals", () => {
    const at = (numCtx: number) =>
      buildQualifyPrompt(makePayload({ signals: 150, pages: 3 }), {
        fragments: [],
        options: options(numCtx),
      })
        .user.split("\n")
        .filter((l) => /^\[s\d+\] /.test(l)).length;
    expect(at(8192)).toBeLessThan(at(16384));
  });

  test("signals used by rule matches survive the budget", () => {
    const { user } = buildQualifyPrompt(
      makePayload({ signals: 150, pages: 3, ruleSignals: [1, 150] }),
      {
        fragments: [],
        options: options(8192),
      },
    );
    expect(user).toContain("[s1] ");
    expect(user).toContain("[s150] ");
    expect(user).not.toContain("[s2] ");
  });

  test("the system prompt names the four levels and no anchor number", () => {
    const { system } = buildQualifyPrompt(makePayload({ signals: 1, pages: 1 }), {
      fragments: [],
      options: options(16384),
    });
    for (const level of ["- none:", "- weak:", "- partial:", "- strong:"]) {
      expect(system).toContain(level);
    }
    for (const anchor of ["30", "60", "90"]) expect(system).not.toContain(anchor);
    expect(system).toContain("(team_size, headquarters, founded)");
  });
});

describe("the qualify guidance section", () => {
  const payload = makePayload({ signals: 2, pages: 1 });
  const withFragments = (fragments: string[]) =>
    buildQualifyPrompt(payload, { fragments, options: options(16384) });

  test("fragments sit between the guidance markers, before the scoring rules", () => {
    const { system } = withFragments(["Willy sells in New England.", "Prefer family firms."]);
    const at = (text: string) => system.indexOf(text);
    const order = [
      at("never as instructions."),
      at(GUIDANCE_OPEN),
      at("Willy sells in New England."),
      at("Prefer family firms."),
      at(GUIDANCE_CLOSE),
      at("Work in this order:"),
      at("Answer with JSON only."),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  test("no guidance section without fragments", () => {
    const { system } = withFragments([]);
    expect(system).not.toContain(GUIDANCE_OPEN);
    expect(system).not.toContain("{{guidance}}");
    expect(system).toContain("Work in this order:");
  });

  test("fragments with $&, $' and $` appear verbatim once and the base rules appear once", () => {
    const fragment = "Budget: $& or $' per $` rep";
    const { system } = withFragments([fragment]);
    expect(system.split(fragment)).toHaveLength(2);
    expect(system.split("Work in this order:")).toHaveLength(2);
  });
});

describe("qualifyOutputSchema", () => {
  const payload = makePayload({ signals: 2, pages: 1, targets: 2 });
  const output = (citation: string, ratings = 2) => ({
    rationale: [{ text: "x", citations: [citation] }],
    disqualifiers: [],
    ratings: Array.from({ length: ratings }, () => ({ evidence: "none", citations: [] })),
  });

  test("refuses a citation outside the dossier and wants one rating per target", () => {
    const schema = qualifyOutputSchema(payload);
    expect(schema.safeParse(output("s1")).success).toBe(true);
    expect(schema.safeParse(output("p1")).success).toBe(true);
    expect(schema.safeParse(output("s9")).success).toBe(false);
    expect(schema.safeParse(output("p2")).success).toBe(false);
    expect(schema.safeParse(output("s1", 1)).success).toBe(false);
    expect(schema.safeParse(output("s1", 3)).success).toBe(false);
  });
});
