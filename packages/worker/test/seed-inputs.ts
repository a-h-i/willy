import type { JsonValue } from "@willy/shared/engine";
import { evaluate } from "../../api/src/engine/cel";
import { PIPELINE_SEEDS } from "../../api/src/pipelines/seeds";

export interface SeededCall {
  pipeline: string;
  node: string;
  tool: string;
  input: Record<string, JsonValue>;
}

interface Fixture {
  entity: Record<string, unknown> | null;
  view: Record<string, unknown>;
  results: Record<string, unknown>;
}

const finding = (kind: string, value: unknown) => ({ kind, value });
const COMPANY = { type: "company", id: "c1", domain: "acme.example", name: "Acme" };

/** What the tool nodes' expressions see for a company with a site and links, and for one with a site and no links. */
export const COMPANY_FIXTURES: Fixture[] = [
  {
    entity: COMPANY,
    view: {
      "site.final_url": "https://acme.example/",
      "site.links": {
        careers: ["https://acme.example/jobs"],
        github: ["https://github.com/acme"],
        status: ["https://status.acme.example"],
      },
      "site.feeds": { items: ["https://acme.example/feed.xml"] },
    },
    results: {
      http: { ports: ["out"], findings: [finding("site.final_url", "https://acme.example/")] },
      pages: {
        ports: ["out"],
        findings: [
          finding("site.links", {
            careers: ["https://acme.example/jobs"],
            github: ["https://github.com/acme"],
            status: ["https://status.acme.example"],
          }),
        ],
      },
    },
  },
  {
    entity: COMPANY,
    view: { "site.final_url": "https://acme.example/" },
    results: {
      http: { ports: ["out"], findings: [finding("site.final_url", "https://acme.example/")] },
      pages: {
        ports: ["out"],
        findings: [finding("site.links", { careers: [], github: [], status: [] })],
      },
    },
  },
];

const SOURCE_FIXTURE: Fixture = { entity: null, view: {}, results: {} };

/** Every tool node of every default pipeline with its input evaluated over each fixture. */
export function seededCalls(): SeededCall[] {
  const calls: SeededCall[] = [];
  for (const seed of PIPELINE_SEEDS) {
    const { name, doc } = seed.build(() => crypto.randomUUID());
    for (const node of doc.nodes) {
      if (node.type !== "tool" && node.type !== "source") continue;
      const { tool, input } = node.config as { tool: string; input: Record<string, string> };
      const fixtures = node.type === "source" ? [SOURCE_FIXTURE] : COMPANY_FIXTURES;
      for (const fixture of fixtures) {
        const context = { ...fixture, trigger: { kind: "click" }, seenAt: {}, now: new Date() };
        const evaluated = Object.fromEntries(
          Object.entries(input).map(([field, expr]) => [field, evaluate(expr, context)]),
        );
        calls.push({ pipeline: name, node: node.id, tool, input: evaluated });
      }
    }
  }
  return calls;
}
