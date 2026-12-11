import { beforeEach, describe, expect, test } from "bun:test";
import type { EntityRef } from "@willy/shared/engine";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { companies, evidence, runs } from "../src/db/schema";
import { startRun } from "../src/engine";
import { MAX_RENDERED_CHARS } from "../src/engine/nodes/llm";
import { createWorkerToken } from "../src/workers/tokens";
import { findingResult, insertCompany } from "./engine-fixtures";
import { testApp, workerApi } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

const MODEL = "llm:ollama:qwen3:14b";
const OUTPUT_SCHEMA = { type: "object", properties: { size: { type: "number" } } };
const FINDING_MAP = [{ kind: "llm.size", value: "/size", url: "/url" }];

let app: App;
let db: Db;
let userId: string;
let token: string;
let company: EntityRef;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const llmNode = (config: Record<string, unknown> = {}) => ({
  id: "l",
  type: "llm",
  config: {
    connectors: [MODEL],
    system: "",
    prompt: "hello",
    outputSchema: OUTPUT_SCHEMA,
    findingMap: FINDING_MAP,
    ...config,
  },
});

const save = (node: unknown) =>
  send("POST", "/pipelines", { name: "x", doc: { nodes: [node], edges: [] } });

async function issuePaths(res: Response): Promise<string[]> {
  expect(res.status).toBe(400);
  const body = (await res.json()) as { issues: { path: (string | number)[] }[] };
  return body.issues.map((i) => i.path.join("."));
}

async function start(node: unknown): Promise<string> {
  const res = await save(node);
  expect(res.status).toBe(201);
  const { id: pipelineId } = (await res.json()) as { id: string };
  const started = await db.transaction((tx) =>
    startRun(tx, { pipelineId, entity: company, trigger: { kind: "click", userId } }),
  );
  if (!("runId" in started)) throw new Error(`not started: ${started.skipped}`);
  return started.runId;
}

interface Claimed {
  id: string;
  leaseToken: string;
  payload: { call: Record<string, unknown> };
}
async function addEvidence(kind: string, value: unknown) {
  const res = await send("POST", `/entities/company/${company.id}/evidence`, {
    kind,
    value,
    source: { url: "https://acme.example/" },
  });
  expect(res.status).toBe(201);
}

async function claim(api: ReturnType<typeof workerApi>): Promise<Claimed> {
  const [job] = (await (await api.claim(5)).json()) as Claimed[];
  if (!job) throw new Error("no job claimed");
  return job;
}

beforeEach(async () => {
  let user: { id: string };
  ({ app, db, user } = await testApp());
  userId = user.id;
  token = (await createWorkerToken(db, "w")).token;
  company = await insertCompany(db, "acme.example");
});

describe("the llm node", () => {
  test("a save refuses a bad expression, an unclosed {{ and a schema that does not compile under their fields", async () => {
    expect(await issuePaths(await save(llmNode({ prompt: "x {{ entity.domain + }}" })))).toEqual([
      "doc.nodes.0.config.prompt",
    ]);
    expect(await issuePaths(await save(llmNode({ system: "x {{ entity.domain" })))).toEqual([
      "doc.nodes.0.config.system",
    ]);
    expect(await issuePaths(await save(llmNode({ prompt: "{{ nope.x }}" })))).toEqual([
      "doc.nodes.0.config.prompt",
    ]);
    expect(await issuePaths(await save(llmNode({ outputSchema: { type: "nonsense" } })))).toEqual([
      "doc.nodes.0.config.outputSchema",
    ]);
    expect(await issuePaths(await save(llmNode({ connectors: [] })))).toEqual([
      "doc.nodes.0.config.connectors",
    ]);
  });

  test("its job holds the rendered system and prompt and the connectors; findings are stored", async () => {
    await db.update(companies).set({ name: "Acme" }).where(eq(companies.id, company.id));
    await addEvidence("profile", { items: [{ name: "Willy" }] });
    await addEvidence("notes", ["first", "second"]);
    const runId = await start(
      llmNode({
        system: "You research {{ entity.name }}.",
        prompt:
          'Notes:\n{{ view["notes"] }}\nLeaders: {{ view["profile"] }}\nDomain: {{ entity.domain }}',
      }),
    );
    const api = workerApi(app, token, { capabilities: [MODEL] });
    const job = await claim(api);
    expect(job.payload.call).toMatchObject({
      kind: "llm",
      connectors: [MODEL],
      system: "You research Acme.",
      prompt:
        'Notes:\nfirst\n\nsecond\nLeaders: {"items":[{"name":"Willy"}]}\nDomain: acme.example',
      outputSchema: OUTPUT_SCHEMA,
      findingMap: FINDING_MAP,
    });
    expect((await api.complete(job.id, job.leaseToken, findingResult("llm.size", 12))).status).toBe(
      204,
    );
    const [run] = await db.select({ state: runs.state }).from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("done");
    const rows = await db.select().from(evidence).where(eq(evidence.kind, "llm.size"));
    expect(rows.map((r) => r.value)).toEqual([12]);
  });

  test("text without {{ reaches the job unchanged", async () => {
    await start(llmNode({ prompt: "a { b } c" }));
    const job = await claim(workerApi(app, token, { capabilities: [MODEL] }));
    expect(job.payload.call.prompt).toBe("a { b } c");
  });

  test("a run whose connectors no worker offers waits, naming them", async () => {
    await start(llmNode({ connectors: [MODEL, "llm:ollama:other:latest"] }));
    const res = await send("GET", `/entities/company/${company.id}/runs`);
    const [run] = (await res.json()) as {
      state: string;
      nodes: { nodeId: string; waitReason: string | null }[];
    }[];
    expect(run?.state).toBe("waiting");
    const reason = run?.nodes.find((n) => n.nodeId === "l")?.waitReason;
    expect(reason).toContain(MODEL);
    expect(reason).toContain("llm:ollama:other:latest");
  });

  test("a rendered prompt over the size cap stops the run at the node, naming the size and the cap", async () => {
    await addEvidence("notes", "x".repeat(MAX_RENDERED_CHARS + 1));
    const runId = await start(llmNode({ prompt: "{{ view['notes'] }}" }));
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toContain(String(MAX_RENDERED_CHARS));
    expect(run?.reason).toContain(String(MAX_RENDERED_CHARS + 1));
  });

  test("a failing expression at run names the field and the expression", async () => {
    const runId = await start(llmNode({ prompt: "{{ view['missing'] }}" }));
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    expect(run?.state).toBe("stopped");
    expect(run?.reason).toContain("prompt: {{ view['missing'] }}");
  });
});
