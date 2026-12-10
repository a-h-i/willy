import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { RobotsCache } from "../src/net/robots";
import { enrichStatus, StatusUnavailableError } from "../src/plugins/enrich/status";
import { STEPS } from "../src/plugins/step-schemas";
import { ctxOf, html, json, type Reply, router } from "./web-fakes";

const dir = `${import.meta.dir}/fixtures/status`;
const fixture = (name: string) => Bun.file(`${dir}/${name}`).text();
const xml = (body: string) =>
  new Response(body, { headers: { "content-type": "application/rss+xml; charset=utf-8" } });
const redirect = (to: string, status = 301) =>
  new Response(null, { status, headers: { location: to } });

const NOW = new Date("2026-12-05T12:00:00Z");
beforeEach(() => setSystemTime(NOW));
afterAll(() => setSystemTime());

const payload = { domain: "acme.example", name: "Acme", statusLinks: [] as string[] };
const STATUS = "https://status.acme.example";

const allowAll = (host: string): Record<string, Reply> => ({
  [`https://${host}/robots.txt`]: new Response("User-agent: *\nDisallow: /api/\nDisallow: /embed/"),
  [`https://${host}/`]: html("<html><body>Status</body></html>"),
});

const statuspageRoutes = async (host = "status.acme.example"): Promise<Record<string, Reply>> => ({
  ...allowAll(host),
  [`https://${host}/history.rss`]: xml(await fixture("statuspage-history.rss")),
});

const statuspageItem = (
  link: string,
  title: string,
  pub: string,
  updates: [string, number, string, string][],
) =>
  `<rss version="2.0"><channel><title>Acme Status - Incident History</title><link>${link}</link>
  <item><title>${title}</title><link>${link}/incidents/x</link><pubDate>${pub}</pubDate><description>${updates
    .map(
      ([mon, day, time, status]) =>
        `&lt;p&gt;&lt;small&gt;${mon} &lt;var data-var='date'&gt; ${day}&lt;/var&gt;, &lt;var data-var='time'&gt;${time}&lt;/var&gt; UTC&lt;/small&gt;&lt;br&gt;&lt;strong&gt;${status}&lt;/strong&gt; - text.&lt;/p&gt;`,
    )
    .join("")}</description></item></channel></rss>`;

const first = async (routes: Record<string, Reply>, over: Partial<typeof payload> = {}) => {
  const { fetch, requested } = router(routes);
  const out = await enrichStatus({ ...payload, ...over }, ctxOf(fetch));
  expect(STEPS.enrich_status.result.safeParse(out).success).toBe(true);
  return { signals: out.signals, signal: out.signals[0], requested };
};

describe("enrich_status", () => {
  test("statuspage: counts incidents from history.rss and skips maintenance", async () => {
    const { signals, requested } = await first(await statuspageRoutes());
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      type: "status_history",
      step: "status",
      url: `${STATUS}/`,
      strength: "strong",
      value: {
        vendor: "statuspage",
        incidents30: 3,
        incidents90: 4,
        lastIncidentDays: 1,
        longestHours90: 5,
      },
    });
    expect(signals[0]?.evidence).toBe("Statuspage, 6 incidents read, feed holds the last 25");
    expect(requested.filter((u) => u.includes("/api/"))).toEqual([]);
  });

  test("statuspage: Postmortem after Resolved keeps the Resolved end", async () => {
    const feed = statuspageItem(STATUS, "Outage", "Thu, 03 Dec 2026 08:00:00 +0000", [
      ["Dec", 4, "09:00", "Postmortem"],
      ["Dec", 3, "10:30", "Resolved"],
      ["Dec", 3, "08:00", "Investigating"],
    ]);
    const { signal } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/history.rss`]: xml(feed),
    });
    expect(signal?.value).toMatchObject({ longestHours90: 3, lastIncidentDays: 2 });
  });

  test("statuspage: an update on Dec 31 in an item published on Jan 1 is read as the year before", async () => {
    setSystemTime(new Date("2026-01-20T12:00:00Z"));
    const host = "https://status.newyear.example";
    const feed = statuspageItem(host, "Outage", "Thu, 01 Jan 2026 00:20:00 +0000", [
      ["Jan", 1, "01:00", "Resolved"],
      ["Dec", 31, "23:50", "Investigating"],
    ]);
    const { signal } = await first(
      {
        [`${host}/robots.txt`]: new Response(""),
        [`${host}/`]: html("<html></html>"),
        [`${host}/history.rss`]: xml(feed),
      },
      { domain: "newyear.example" },
    );
    expect(signal?.value).toMatchObject({
      incidents30: 1,
      lastIncidentDays: 19,
      longestHours90: 2,
    });
  });

  test("betterstack: counts reports in index.json, ongoing without a duration, maintenance, future and duplicates dropped", async () => {
    const { signal, requested } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/index.json`]: json(await fixture("betterstack-index.json")),
    });
    expect(signal?.value).toEqual({
      vendor: "betterstack",
      incidents30: 2,
      incidents90: 2,
      lastIncidentDays: 2,
      longestHours90: 6,
    });
    expect(signal?.evidence).toBe("Better Stack, 2 incidents read");
    expect(requested).toContain(`${STATUS}/history.rss`);
  });

  test("incidentio: counts feed items, deduplicated, with no longest hours", async () => {
    const { signal } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/feed.rss`]: xml(await fixture("incidentio-feed.rss")),
    });
    expect(signal?.value).toEqual({
      vendor: "incidentio",
      incidents30: 2,
      incidents90: 3,
      lastIncidentDays: 0,
      longestHours90: null,
    });
  });

  test("an RSS at feed.rss without the incident.io generator is not read as incidents", async () => {
    const { signals } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/feed.rss`]: xml(await fixture("blog-feed.rss")),
    });
    expect(signals).toEqual([]);
  });

  test("malformed JSON and broken RSS give no signal", async () => {
    const { signals } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/index.json`]: json('{"data":'),
      [`${STATUS}/history.rss`]: xml("<rss><channel><item>"),
    });
    expect(signals).toEqual([]);
  });

  test("a soft-404 HTML page at every endpoint gives no signal", async () => {
    const routes = allowAll("status.acme.example");
    for (const path of ["/history.rss", "/index.json", "/feed.rss"])
      routes[`${STATUS}${path}`] = html("<html>Not found, but 200</html>");
    expect((await first(routes)).signals).toEqual([]);
  });

  test("no page: no link, no status host, no statuspage.io guess gives no signal", async () => {
    const out = await enrichStatus(payload, {
      ...ctxOf(router({}).fetch),
      fetch: (async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
      }) as unknown as typeof fetch,
    });
    expect(out.signals).toEqual([]);
  });

  test("a robots.txt answering 503 asks for the retry when its cached answer expires", async () => {
    const t0 = Date.parse("2026-06-01T12:00:00Z");
    const failed = await enrichStatus(
      { ...payload, statusLinks: ["https://status.acme.example"] },
      {
        ...ctxOf(
          router({ "https://status.acme.example/robots.txt": new Response("", { status: 503 }) })
            .fetch,
        ),
        robots: new RobotsCache(null, () => t0),
      },
    ).catch((err: unknown) => err);
    expect(failed).toBeInstanceOf(StatusUnavailableError);
    expect((failed as StatusUnavailableError).retryAt?.toISOString()).toBe(
      new Date(t0 + 5 * 60_000).toISOString(),
    );
  });

  test("a connection reset or timeout at robots.txt is unavailable, not a missing page", async () => {
    for (const err of [
      Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      Object.assign(new Error("timed out"), { name: "TimeoutError" }),
    ]) {
      await expect(
        enrichStatus(payload, {
          ...ctxOf(router({}).fetch),
          fetch: (async () => {
            throw err;
          }) as unknown as typeof fetch,
        }),
      ).rejects.toBeInstanceOf(StatusUnavailableError);
    }
  });

  test("better stack: the entry cap counts reports, not the resources before them", async () => {
    const resources = Array.from({ length: 250 }, (_, i) => ({
      id: `r${i}`,
      type: "status_resource",
      attributes: {},
    }));
    const report = (id: string) => ({
      id,
      type: "status_report",
      attributes: {
        report_type: "manual",
        starts_at: "2026-12-01T00:00:00.000Z",
        ends_at: "2026-12-01T01:00:00.000Z",
      },
    });
    const doc = {
      data: { type: "status_page" },
      included: [...resources, report("a"), report("b")],
    };
    const { signal } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/index.json`]: json(JSON.stringify(doc)),
    });
    expect(signal?.value).toMatchObject({ vendor: "betterstack", incidents90: 2 });
  });

  test("incident.io: an item with a malformed link is skipped", async () => {
    const feed = (await fixture("incidentio-feed.rss")).replace(
      "</channel>",
      "<item><title>Bad</title><link>http://[</link><pubDate>Wed, 02 Dec 2026 12:00:00 GMT</pubDate></item></channel>",
    );
    const { signal } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/feed.rss`]: xml(feed),
    });
    expect(signal?.value).toMatchObject({ vendor: "incidentio", incidents90: 3 });
  });

  test("a feed is read to at most 200 items and 1 MiB", async () => {
    const item = (i: number, pad: string) =>
      `<item><title>t</title><link>${STATUS}/incidents/${i}</link><pubDate>Wed, 02 Dec 2026 12:00:00 GMT</pubDate><description>${pad}</description></item>`;
    const wrap = (items: string) =>
      `<rss version="2.0"><channel><title>Acme Status - Incident History</title><link>${STATUS}</link>${items}</channel></rss>`;
    const small = wrap(Array.from({ length: 250 }, (_, i) => item(i, "x")).join(""));
    const big = wrap(Array.from({ length: 250 }, (_, i) => item(i, "x".repeat(8000))).join(""));
    const read = async (body: string) =>
      (
        await first({
          ...allowAll("status.acme.example"),
          [`${STATUS}/history.rss`]: xml(body),
        })
      ).signal;
    expect((await read(small))?.value).toMatchObject({ incidents90: 200 });
    const capped = (await read(big))?.value as { incidents90: number };
    expect(capped.incidents90).toBeGreaterThan(100);
    expect(capped.incidents90).toBeLessThan(140);
  });

  test("a linked page that redirects to another host is read there and records that URL", async () => {
    const { signal, requested } = await first(
      {
        "https://acme.example/robots.txt": new Response(""),
        "https://acme.example/status": redirect("https://acme.statuspage.io/"),
        ...(await statuspageRoutes("acme.statuspage.io")),
      },
      { statusLinks: ["https://acme.example/status"] },
    );
    expect(signal?.url).toBe("https://acme.statuspage.io/");
    expect(signal?.value).toMatchObject({ vendor: "statuspage" });
    expect(requested).toContain("https://acme.example/robots.txt");
    expect(requested).toContain("https://acme.statuspage.io/robots.txt");
    expect(requested).toContain("https://acme.statuspage.io/history.rss");
  });

  test("a probe redirecting off the page's site is not followed", async () => {
    const { signals, requested } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/history.rss`]: redirect("https://other.example/x.rss", 302),
      "https://other.example/robots.txt": new Response(""),
      "https://other.example/x.rss": xml(await fixture("statuspage-history.rss")),
    });
    expect(signals).toEqual([]);
    expect(requested.filter((u) => u.includes("other.example"))).toEqual([]);
  });

  test("a guessed statuspage.io page whose feed links another site is dropped", async () => {
    const feed = (await fixture("statuspage-history.rss")).replace(
      `<link>${STATUS}</link>`,
      "<link>https://acme.statuspage.io</link>",
    );
    const routes = {
      ...allowAll("acme.statuspage.io"),
      "https://acme.statuspage.io/history.rss": xml(feed),
    };
    expect((await first(routes)).signals).toEqual([]);
  });

  test("a guessed statuspage.io page whose feed links the lead's site counts", async () => {
    const { signal } = await first(await statuspageRoutes("acme.statuspage.io"));
    expect(signal?.url).toBe("https://acme.statuspage.io/");
    expect(signal?.value).toMatchObject({ vendor: "statuspage", incidents90: 4 });
  });

  test("robots disallowing history.rss reads nothing there", async () => {
    const routes = await statuspageRoutes();
    routes[`${STATUS}/robots.txt`] = new Response("User-agent: *\nDisallow: /history.rss");
    const { signals, requested } = await first(routes);
    expect(signals).toEqual([]);
    expect(requested).not.toContain(`${STATUS}/history.rss`);
  });

  test("incident.io custom domain: a robots.txt redirect to the marketing page allows the read", async () => {
    const { signal } = await first(
      {
        "https://status.openai.example/robots.txt": redirect(
          "https://incident.example/status-pages",
          307,
        ),
        "https://incident.example/status-pages": html("<html><body>Status pages</body></html>"),
        "https://status.openai.example/": html("<html></html>"),
        "https://status.openai.example/feed.rss": xml(await fixture("incidentio-feed.rss")),
      },
      { domain: "openai.example", name: "OpenAI" },
    );
    expect(signal?.value).toMatchObject({ vendor: "incidentio", incidents90: 3 });
  });

  test("incident.io hosted off the lead's site: a robots.txt redirect elsewhere is followed and obeyed", async () => {
    const { signals, requested } = await first(
      {
        "https://statuspage.incident.example/robots.txt": redirect(
          "https://marketing.example/status",
        ),
        "https://marketing.example/status": new Response("User-agent: *\nDisallow: /feed.rss\n"),
        "https://statuspage.incident.example/": html("<html></html>"),
        "https://statuspage.incident.example/feed.rss": xml(await fixture("incidentio-feed.rss")),
      },
      { statusLinks: ["https://statuspage.incident.example/"] },
    );
    expect(signals).toEqual([]);
    expect(requested).toContain("https://marketing.example/status");
    expect(requested).not.toContain("https://statuspage.incident.example/feed.rss");
  });

  test("a 503 at a probe with no other answer throws StatusUnavailableError", async () => {
    const routes = allowAll("status.acme.example");
    routes[`${STATUS}/history.rss`] = new Response("down", { status: 503 });
    await expect(first(routes)).rejects.toBeInstanceOf(StatusUnavailableError);
  });

  test("a 503 robots.txt throws", async () => {
    const routes = await statuspageRoutes();
    routes[`${STATUS}/robots.txt`] = new Response("down", { status: 503 });
    await expect(first(routes)).rejects.toBeInstanceOf(StatusUnavailableError);
  });

  test("a 404 everywhere returns no signal", async () => {
    expect((await first({})).signals).toEqual([]);
  });

  test("the first candidate that yields a signal stops the search", async () => {
    const { signal, requested } = await first(await statuspageRoutes("status.other.example"), {
      statusLinks: ["https://status.other.example/"],
    });
    expect(signal?.url).toBe("https://status.other.example/");
    expect(requested.some((u) => u.includes("status.acme.example"))).toBe(false);
  });

  test("at most four candidates are tried", async () => {
    const links = [1, 2, 3, 4, 5].map((i) => `https://s${i}.example/`);
    const { requested } = await first({}, { statusLinks: links });
    const pages = requested.filter((u) => !u.endsWith("/robots.txt") && u.endsWith("/"));
    expect(pages).toHaveLength(4);
  });

  test("an empty history is a signal with zero incidents", async () => {
    const feed =
      '<rss version="2.0"><channel><title>Acme Status - Incident History</title><link>https://status.acme.example</link></channel></rss>';
    const { signal } = await first({
      ...allowAll("status.acme.example"),
      [`${STATUS}/history.rss`]: xml(feed),
    });
    expect(signal?.value).toEqual({
      vendor: "statuspage",
      incidents30: 0,
      incidents90: 0,
      lastIncidentDays: null,
      longestHours90: null,
    });
  });

  test("no log line carries a URL or host", async () => {
    const lines: string[] = [];
    const { fetch } = router({
      "https://acme.example/robots.txt": new Response(""),
      "https://acme.example/status": redirect("https://acme.statuspage.io/"),
      ...(await statuspageRoutes("acme.statuspage.io")),
    });
    await enrichStatus(
      { ...payload, statusLinks: ["https://acme.example/status"] },
      { ...ctxOf(fetch), log: (m: string) => lines.push(m) },
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toMatch(/acme|https?:|\.io|\.example/i);
  });

  test("no log line carries a host when a robots fetch fails", async () => {
    const lines: string[] = [];
    await enrichStatus(payload, {
      ...ctxOf(router({}).fetch),
      log: (m: string) => lines.push(m),
      fetch: (async () => {
        throw Object.assign(new Error("getaddrinfo ENOTFOUND status.acme.example"), {
          code: "ENOTFOUND",
        });
      }) as unknown as typeof fetch,
    });
    for (const line of lines) expect(line).not.toMatch(/acme|https?:|\.io|\.example/i);
  });
});
