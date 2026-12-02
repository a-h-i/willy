import { describe, expect, test } from "bun:test";
import { VERSION } from "../src";
import { createLogger, prettyLine } from "../src/log";

function capture(opts: { level?: string; pretty?: boolean } = {}) {
  const lines: string[] = [];
  const log = createLogger({ service: "willy-api", ...opts, write: (l) => lines.push(l) });
  return { log, lines };
}

describe("createLogger", () => {
  test("a log line is JSON with time, level, service, version and msg", () => {
    const { log, lines } = capture();
    log.info({ jobId: "j1" }, "claimed");
    expect(lines).toHaveLength(1);
    const record = JSON.parse(lines[0] ?? "");
    expect(record).toMatchObject({
      level: 30,
      service: "willy-api",
      version: VERSION,
      msg: "claimed",
      jobId: "j1",
    });
    expect(new Date(record.time).toISOString()).toBe(record.time);
  });

  test("an error is serialised with its message and stack", () => {
    const { log, lines } = capture();
    log.error({ err: new Error("loman fell over") }, "failed");
    const record = JSON.parse(lines[0] ?? "");
    expect(record.err.message).toBe("loman fell over");
    expect(record.err.stack).toContain("loman fell over");
  });

  test("the authorization header never appears in a line", () => {
    const { log, lines } = capture();
    log.info({ req: { headers: { authorization: "Bearer secret-1" } } }, "request");
    log.info({ authorization: "Bearer secret-2" }, "request");
    expect(lines.join()).not.toContain("secret");
  });

  test("cookies never appear in a line", () => {
    const { log, lines } = capture();
    log.info({ req: { headers: { cookie: "willy_session=secret-1" } } }, "request");
    log.info({ res: { headers: { "set-cookie": "willy_session=secret-2" } } }, "request");
    log.info({ cookie: "secret-3", "set-cookie": "secret-4" }, "request");
    log.info({ headers: { cookie: "secret-5", "set-cookie": "secret-6" } }, "x");
    log.info({ upstream: { headers: { authorization: "secret-7", cookie: "secret-8" } } }, "x");
    expect(lines.join()).not.toContain("secret");
  });

  test("the Gemini key header never appears in a line", () => {
    const { log, lines } = capture();
    log.info({ headers: { "x-goog-api-key": "secret-1" } }, "x");
    log.info({ req: { headers: { "x-goog-api-key": "secret-2" } } }, "x");
    log.info({ "x-goog-api-key": "secret-3" }, "x");
    expect(lines.join()).not.toContain("secret");
  });

  test("a cyclic payload logs without throwing", () => {
    const { log, lines } = capture();
    const payload: Record<string, unknown> = { name: "loman" };
    payload.self = payload;
    expect(() => log.info({ payload, headers: { cookie: "secret-1" } }, "cyclic")).not.toThrow();
    expect(lines).toHaveLength(1);
    expect(lines.join()).not.toContain("secret");
  });

  test("pretty format prints one line with level and message", () => {
    const { log, lines } = capture({ pretty: true });
    log.warn({ domain: "loman.example", err: new Error("no mx") }, "lookup failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(
      /^\d\d:\d\d:\d\d\.\d{3} WARN {2}lookup failed domain=loman\.example err="no mx"\n$/,
    );
  });
});

describe("prettyLine", () => {
  test("text that is not a log record comes back unchanged", () => {
    expect(prettyLine("plain text")).toBe("plain text");
    expect(prettyLine('{"a":1}')).toBe('{"a":1}');
  });
});
