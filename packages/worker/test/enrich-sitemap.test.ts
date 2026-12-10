import { describe, expect, test } from "bun:test";
import type { Signal } from "@willy/shared";
import { enrichPages } from "../src/plugins/enrich/pages";
import { STEPS } from "../src/plugins/step-schemas";
import type { ToolRunner } from "../src/tools/ctx";

const signal = new AbortController().signal;

type Reply = Response | (() => Response);
const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
const xml = (body: string) =>
  new Response(body, { headers: { "content-type": "application/xml" } });

function router(routes: Record<string, Reply>) {
  const requested: string[] = [];
  const impl = async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    const reply = routes[url];
    if (!reply) return new Response("not found", { status: 404 });
    return typeof reply === "function" ? reply() : reply.clone();
  };
  return { fetch: impl as unknown as typeof fetch, requested };
}

const run: ToolRunner = async (_cmd, _args, opts) => {
  const title = /<title>(.*?)<\/title>/.exec(opts.stdin ?? "")?.[1] ?? null;
  const text = /<p>(.*?)<\/p>/.exec(opts.stdin ?? "")?.[1] ?? "";
  return { stdout: JSON.stringify({ title, text }), stderr: "", code: 0 };
};

const ctxOf = (fetchImpl: typeof fetch) => ({
  signal,
  log: () => {},
  fetch: fetchImpl,
  spacingMs: 0,
  run,
});

const payload = { domain: "acme.example", baseUrl: "https://acme.example/" };
const ORIGIN = "https://acme.example";
const page = (name: string) => html(`<title>${name}</title><p>${name} text</p>`);
const urlset = (entries: (string | { loc: string; priority?: number })[]) =>
  `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries
    .map((e) => {
      const { loc, priority } = typeof e === "string" ? { loc: e, priority: undefined } : e;
      const p = priority === undefined ? "" : `<priority>${priority}</priority>`;
      return `<url><loc>${loc}</loc>${p}</url>`;
    })
    .join("")}</urlset>`;

const ofType = <T extends Signal["type"]>(signals: Signal[], type: T) =>
  signals.filter((s): s is Extract<Signal, { type: T }> => s.type === type);

function site(
  sitemap: string,
  extra: Record<string, Reply> = {},
  robots = "User-agent: *\nAllow: /\n",
) {
  const routes: Record<string, Reply> = {
    [`${ORIGIN}/robots.txt`]: new Response(robots),
    [`${ORIGIN}/`]: page("Home"),
    [`${ORIGIN}/sitemap.xml`]: xml(sitemap),
    ...extra,
  };
  return routes;
}
const sitemapPages = (out: Awaited<ReturnType<typeof enrichPages>>) =>
  out.pages.filter((p) => p.kind === "sitemap");

describe("sitemap discovery", () => {
  test("pages from /sitemap.xml are stored as kind sitemap with their title", async () => {
    const { fetch } = router(
      site(urlset([`${ORIGIN}/blog/hello`]), { [`${ORIGIN}/blog/hello`]: page("Hello post") }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)).toEqual([
      { url: `${ORIGIN}/blog/hello`, kind: "sitemap", text: "Hello post text" },
    ]);
    expect(
      ofType(out.signals, "page").find((s) => s.url === `${ORIGIN}/blog/hello`)?.value,
    ).toEqual({ kind: "sitemap", title: "Hello post" });
    expect(STEPS.enrich_pages.result.safeParse(out).success).toBe(true);
  });

  test("robots.txt Sitemap lines win over /sitemap.xml", async () => {
    const { fetch, requested } = router(
      site(
        urlset([`${ORIGIN}/wrong`]),
        {
          [`${ORIGIN}/maps/main.xml`]: xml(urlset([`${ORIGIN}/right`])),
          [`${ORIGIN}/right`]: page("Right"),
        },
        `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/maps/main.xml\n`,
      ),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/right`]);
    expect(requested).not.toContain(`${ORIGIN}/sitemap.xml`);
  });

  test("an index reads only its first child", async () => {
    const index = `<sitemapindex><sitemap><loc>${ORIGIN}/s1.xml</loc></sitemap><sitemap><loc>${ORIGIN}/s2.xml</loc></sitemap></sitemapindex>`;
    const { fetch, requested } = router(
      site(index, {
        [`${ORIGIN}/s1.xml`]: xml(urlset([`${ORIGIN}/one`])),
        [`${ORIGIN}/s2.xml`]: xml(urlset([`${ORIGIN}/two`])),
        [`${ORIGIN}/one`]: page("One"),
        [`${ORIGIN}/two`]: page("Two"),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/one`]);
    expect(requested).not.toContain(`${ORIGIN}/s2.xml`);
  });

  test("an index whose first child is .xml.gz reads the first other child", async () => {
    const index = `<sitemapindex><sitemap><loc>${ORIGIN}/s1.xml.gz</loc></sitemap><sitemap><loc>${ORIGIN}/s2.xml</loc></sitemap><sitemap><loc>${ORIGIN}/s3.xml</loc></sitemap></sitemapindex>`;
    const { fetch, requested } = router(
      site(index, {
        [`${ORIGIN}/s2.xml`]: xml(urlset([`${ORIGIN}/two`])),
        [`${ORIGIN}/s3.xml`]: xml(urlset([`${ORIGIN}/three`])),
        [`${ORIGIN}/two`]: page("Two"),
        [`${ORIGIN}/three`]: page("Three"),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/two`]);
    expect(requested).not.toContain(`${ORIGIN}/s1.xml.gz`);
    expect(requested).not.toContain(`${ORIGIN}/s3.xml`);
  });

  test("an index listing only .gz children yields no pages and requests none", async () => {
    const index = `<sitemapindex><sitemap><loc>${ORIGIN}/s1.xml.gz</loc></sitemap></sitemapindex>`;
    const { fetch, requested } = router(site(index));
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)).toHaveLength(0);
    expect(requested).not.toContain(`${ORIGIN}/s1.xml.gz`);
  });

  test("takes ten pages of any kind, skipping those the home page already gave", async () => {
    const urls = Array.from({ length: 15 }, (_, i) => `${ORIGIN}/p${i}`);
    const routes = site(urlset([`${ORIGIN}/`, `${ORIGIN}/security`, ...urls]), {
      [`${ORIGIN}/`]: html(`<title>Home</title><p>h</p><a href="/security">Security</a>`),
      [`${ORIGIN}/security`]: page("Security"),
      ...Object.fromEntries(urls.map((u) => [u, page(u)])),
    });
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages.filter((p) => p.kind === "security")).toHaveLength(1);
    expect(sitemapPages(out)).toHaveLength(10);
    expect(requested.filter((u) => u === `${ORIGIN}/security`)).toHaveLength(1);
    expect(requested.filter((u) => u === `${ORIGIN}/`)).toHaveLength(1);
    expect(STEPS.enrich_pages.result.safeParse(out).success).toBe(true);
  });

  test("higher priority first", async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `${ORIGIN}/p${i}`);
    const entries = urls.map((loc, i) => ({ loc, priority: i === 11 ? 1 : 0.5 }));
    const { fetch } = router(
      site(urlset(entries), Object.fromEntries(urls.map((u) => [u, page(u)]))),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)[0]?.url).toBe(`${ORIGIN}/p11`);
  });

  test("without priorities the same pages are picked whatever the listing order", async () => {
    const urls = Array.from({ length: 30 }, (_, i) => `${ORIGIN}/p${i}`);
    const pages = Object.fromEntries(urls.map((u) => [u, page(u)]));
    const pick = async (list: string[]) => {
      const { fetch } = router(site(urlset(list), pages));
      return sitemapPages(await enrichPages(payload, ctxOf(fetch)))
        .map((p) => p.url)
        .sort();
    };
    const first = await pick(urls);
    expect(first).toHaveLength(10);
    expect(await pick([...urls].reverse())).toEqual(first);
    expect(first).not.toEqual(urls.slice(0, 10).sort());
  });

  test("other sites, linkedin and x are never fetched", async () => {
    const bad = [
      "https://linkedin.com/company/acme",
      "https://www.linkedin.com/company/acme",
      "https://x.com/acme",
      "https://twitter.com/acme",
      "https://elsewhere.example/page",
    ];
    const { fetch, requested } = router(
      site(urlset([...bad, `${ORIGIN}/ok`]), { [`${ORIGIN}/ok`]: page("Ok") }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/ok`]);
    for (const url of bad) expect(requested).not.toContain(url);
  });

  test("a sitemap page redirecting to x.com is refused", async () => {
    const { fetch, requested } = router(
      site(urlset([`${ORIGIN}/go`]), {
        [`${ORIGIN}/go`]: new Response(null, {
          status: 302,
          headers: { location: "https://x.com/acme" },
        }),
        "https://x.com/acme": page("X"),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)).toEqual([]);
    expect(requested).not.toContain("https://x.com/acme");
  });

  test("a sitemap and a sitemap page redirecting from the lead's site to another site are followed", async () => {
    const CDN = "https://cdn.other.example";
    const { fetch } = router({
      ...site(""),
      [`${ORIGIN}/sitemap.xml`]: new Response(null, {
        status: 301,
        headers: { location: `${CDN}/acme/sitemap.xml` },
      }),
      [`${CDN}/robots.txt`]: new Response("", { status: 404 }),
      [`${CDN}/acme/sitemap.xml`]: xml(urlset([`${ORIGIN}/moved`])),
      [`${ORIGIN}/moved`]: new Response(null, {
        status: 301,
        headers: { location: "https://blog.other.example/acme" },
      }),
      "https://blog.other.example/robots.txt": new Response("", { status: 404 }),
      "https://blog.other.example/acme": page("Moved"),
    });
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual(["https://blog.other.example/acme"]);
  });

  test("robots rules apply to sitemap pages without a signal", async () => {
    const { fetch, requested } = router(
      site(
        urlset([`${ORIGIN}/private/a`, `${ORIGIN}/open`]),
        { [`${ORIGIN}/private/a`]: page("A"), [`${ORIGIN}/open`]: page("Open") },
        "User-agent: *\nDisallow: /private\n",
      ),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/open`]);
    expect(requested).not.toContain(`${ORIGIN}/private/a`);
    expect(ofType(out.signals, "robots_disallowed")).toEqual([]);
  });

  test("a sitemap robots disallows is not fetched", async () => {
    const { fetch, requested } = router(
      site(
        urlset([`${ORIGIN}/a`]),
        { [`${ORIGIN}/a`]: page("A") },
        "User-agent: *\nDisallow: /sitemap.xml\n",
      ),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)).toEqual([]);
    expect(requested).not.toContain(`${ORIGIN}/sitemap.xml`);
  });

  test("the read stops at the byte cap", async () => {
    let pulled = 0;
    const chunk = new TextEncoder().encode(`<url><loc>${ORIGIN}/filler</loc></url>`.repeat(2000));
    const body = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += chunk.byteLength;
            controller.enqueue(chunk);
            if (pulled > 200 * 1024 * 1024) controller.close();
          },
        }),
        { headers: { "content-type": "application/xml" } },
      );
    const { fetch } = router(site("", { [`${ORIGIN}/sitemap.xml`]: body }));
    await enrichPages(payload, ctxOf(fetch));
    expect(pulled).toBeLessThanOrEqual(5 * 1024 * 1024 + chunk.byteLength * 2);
  });

  test("only the first 10,000 urls are considered", async () => {
    const filler = Array.from({ length: 10_000 }, (_, i) => `${ORIGIN}/f${i}`);
    const late = { loc: `${ORIGIN}/late`, priority: 1 };
    const { fetch, requested } = router(
      site(urlset([...filler, late]), { [`${ORIGIN}/late`]: page("Late") }),
    );
    await enrichPages(payload, ctxOf(fetch));
    expect(requested).not.toContain(`${ORIGIN}/late`);
  });

  test("a failing or missing sitemap changes nothing", async () => {
    const routes = site("");
    delete routes[`${ORIGIN}/sitemap.xml`];
    const { fetch } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages.map((p) => p.kind)).toEqual(["home"]);
  });
  test("the home page listed without a slash, a fragment or other case is not fetched again", async () => {
    const { fetch, requested } = router(
      site(urlset(["https://ACME.example", `${ORIGIN}/#top`, `${ORIGIN}/a`]), {
        [`${ORIGIN}/a`]: page("A"),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/a`]);
    expect(requested.filter((u) => u.toLowerCase().replace(/\/$/, "") === ORIGIN)).toHaveLength(1);
  });

  test("duplicate entries are fetched once", async () => {
    const { fetch, requested } = router(
      site(urlset([`${ORIGIN}/a`, `${ORIGIN}/a`, `${ORIGIN}/a#x`]), { [`${ORIGIN}/a`]: page("A") }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)).toHaveLength(1);
    expect(requested.filter((u) => u === `${ORIGIN}/a`)).toHaveLength(1);
  });

  test("an entry redirecting to a page already stored is not stored twice and costs no slot", async () => {
    const urls = Array.from({ length: 10 }, (_, i) => `${ORIGIN}/p${i}`);
    const { fetch } = router(
      site(urlset([`${ORIGIN}/about-us`, ...urls]), {
        [`${ORIGIN}/`]: html(`<title>Home</title><p>h</p><a href="/security">Security</a>`),
        [`${ORIGIN}/security`]: page("Security"),
        [`${ORIGIN}/about-us`]: new Response(null, {
          status: 301,
          headers: { location: "/security" },
        }),
        ...Object.fromEntries(urls.map((u) => [u, page(u)])),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(out.pages.filter((p) => p.url === `${ORIGIN}/security`)).toHaveLength(1);
    expect(sitemapPages(out)).toHaveLength(10);
  });

  test("a sitemap entry redirecting into an already fetched page does not request it again", async () => {
    const { fetch, requested } = router(
      site(urlset([`${ORIGIN}/about-us`]), {
        [`${ORIGIN}/`]: html(`<title>Home</title><p>h</p><a href="/security">Security</a>`),
        [`${ORIGIN}/security`]: page("Security"),
        [`${ORIGIN}/about-us`]: new Response(null, {
          status: 301,
          headers: { location: "/security" },
        }),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(requested.filter((u) => u === `${ORIGIN}/security`)).toHaveLength(1);
    expect(sitemapPages(out)).toHaveLength(0);
  });

  test("a home-linked page that failed is not tried again from the sitemap", async () => {
    const { fetch, requested } = router(
      site(urlset([`${ORIGIN}/security`, `${ORIGIN}/a`]), {
        [`${ORIGIN}/`]: html(`<title>Home</title><p>h</p><a href="/security">Security</a>`),
        [`${ORIGIN}/a`]: page("A"),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(requested.filter((u) => u === `${ORIGIN}/security`)).toHaveLength(1);
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/a`]);
  });

  test("failed candidates are replaced until ten are stored or twenty attempts are spent", async () => {
    const urls = Array.from({ length: 40 }, (_, i) => `${ORIGIN}/p${i}`);
    const entries = urls.map((loc, i) => ({ loc, priority: 1 - i / 100 }));
    const routes = site(urlset(entries), {});
    for (const u of urls.slice(15)) routes[u] = page(u);
    const { fetch, requested } = router(routes);
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)).toHaveLength(5);
    expect(requested.filter((u) => urls.includes(u))).toHaveLength(20);
  });

  test("a stale entry lets the next candidate take its place", async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `${ORIGIN}/p${i}`);
    const { fetch } = router(
      site(urlset(urls.map((loc, i) => ({ loc, priority: 1 - i / 100 }))), {
        ...Object.fromEntries(urls.slice(1).map((u) => [u, page(u)])),
      }),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)).toHaveLength(10);
    expect(sitemapPages(out).map((p) => p.url)).not.toContain(urls[0]);
  });

  test("robots.txt listing only .gz sitemaps falls back to /sitemap.xml", async () => {
    const { fetch, requested } = router(
      site(
        urlset([`${ORIGIN}/a`]),
        { [`${ORIGIN}/a`]: page("A") },
        `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/sitemap.xml.gz\n`,
      ),
    );
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out).map((p) => p.url)).toEqual([`${ORIGIN}/a`]);
    expect(requested).not.toContain(`${ORIGIN}/sitemap.xml.gz`);
  });

  test("an empty priority counts as 0.5", async () => {
    const urls = Array.from({ length: 12 }, (_, i) => `${ORIGIN}/p${i}`);
    const entries = urls.map((loc) => `<url><loc>${loc}</loc><priority>0.4</priority></url>`);
    entries[11] = `<url><loc>${urls[11]}</loc><priority></priority></url>`;
    const xmlBody = `<urlset>${entries.join("")}</urlset>`;
    const { fetch } = router(site(xmlBody, Object.fromEntries(urls.map((u) => [u, page(u)]))));
    const out = await enrichPages(payload, ctxOf(fetch));
    expect(sitemapPages(out)[0]?.url).toBe(urls[11]);
  });
});
