import { describe, expect, test } from "bun:test";
import { politeFetch } from "../src/net/http";
import { isParkingUrl } from "../src/net/parking";
import { fetchFollowing } from "../src/net/web";

const signal = new AbortController().signal;

/** A fetch answering each URL with a redirect to `hops[url]`, or with a page; records every URL requested. */
function chain(hops: Record<string, string>) {
  const requested: string[] = [];
  const impl = async (input: string | URL | Request) => {
    const url = String(input);
    requested.push(url);
    const next = hops[url];
    if (next) return new Response(null, { status: 302, headers: { location: next } });
    return new Response(`<p>${url}</p>`, { headers: { "content-type": "text/html" } });
  };
  return { fetch: impl as unknown as typeof fetch, requested };
}

const ctxOf = (fetch: typeof globalThis.fetch, leadSite?: string) => ({
  signal,
  log: () => {},
  fetch,
  spacingMs: 0,
  leadSite,
});

describe("fetchFollowing", () => {
  test("a chain starting on the lead's site is followed to another site and reports the final URL", async () => {
    const { fetch, requested } = chain({
      "https://acme.example/careers": "https://jobs.other.example/acme",
    });
    const res = await fetchFollowing("https://acme.example/careers", ctxOf(fetch, "acme.example"));
    expect(res).toMatchObject({ url: "https://jobs.other.example/acme", ok: true });
    expect(requested).toEqual(["https://acme.example/careers", "https://jobs.other.example/acme"]);
  });

  test("a chain starting off the lead's site stays on its own site", async () => {
    const { fetch, requested } = chain({ "https://acme.io/a": "https://other.example/a" });
    const res = await fetchFollowing("https://acme.io/a", ctxOf(fetch, "acme.example"));
    expect(res).toBeNull();
    expect(requested).toEqual(["https://acme.io/a"]);
  });

  test("a chain ending on a parking host is parked and the parking host is never fetched", async () => {
    const { fetch, requested } = chain({
      "https://acme.example/": "https://www.acme.example/",
      "https://www.acme.example/": "https://sedo.com/search/details/?domain=acme.example",
    });
    const res = await fetchFollowing("https://acme.example/", ctxOf(fetch, "acme.example"));
    expect(res).toMatchObject({ parked: true, ok: false, text: "" });
    expect(requested).toEqual(["https://acme.example/", "https://www.acme.example/"]);
  });

  test("an A→B→A loop stops at 5 hops", async () => {
    const { fetch, requested } = chain({
      "https://acme.example/a": "https://acme.example/b",
      "https://acme.example/b": "https://acme.example/a",
    });
    expect(await fetchFollowing("https://acme.example/a", ctxOf(fetch))).toBeNull();
    expect(requested).toHaveLength(6);
  });

  test("6 distinct hops stop at 5", async () => {
    const hops = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [
        `https://acme.example/${i}`,
        `https://acme.example/${i + 1}`,
      ]),
    );
    const { fetch, requested } = chain(hops);
    expect(await fetchFollowing("https://acme.example/0", ctxOf(fetch))).toBeNull();
    expect(requested).toEqual(Array.from({ length: 6 }, (_, i) => `https://acme.example/${i}`));
  });

  test("a refused foreign hop stops the chain", async () => {
    const { fetch, requested } = chain({ "https://acme.example/a": "https://other.example/a" });
    const res = await fetchFollowing("https://acme.example/a", ctxOf(fetch, "acme.example"), {
      beforeHop: async (url) => !url.startsWith("https://other.example"),
    });
    expect(res).toBeNull();
    expect(requested).toEqual(["https://acme.example/a"]);
  });
});

describe("politeFetch redirects", () => {
  test("an A→B→A loop stops at 5 hops", async () => {
    const { fetch, requested } = chain({
      "https://a.example/": "https://b.example/",
      "https://b.example/": "https://a.example/",
    });
    await expect(
      politeFetch("https://a.example/", { signal, fetch, spacingMs: 0 }),
    ).rejects.toThrow("more than 5 redirects");
    expect(requested).toHaveLength(6);
  });

  test("6 distinct hops stop at 5", async () => {
    const hops = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`https://h${i}.example/`, `https://h${i + 1}.example/`]),
    );
    const { fetch, requested } = chain(hops);
    await expect(
      politeFetch("https://h0.example/", { signal, fetch, spacingMs: 0 }),
    ).rejects.toThrow("more than 5 redirects");
    expect(requested).toHaveLength(6);
  });

  test("5 hops are followed", async () => {
    const hops = Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [`https://h${i}.example/`, `https://h${i + 1}.example/`]),
    );
    const { fetch } = chain(hops);
    const res = await politeFetch("https://h0.example/", { signal, fetch, spacingMs: 0 });
    expect(await res.text()).toBe("<p>https://h5.example/</p>");
  });
});

describe("isParkingUrl", () => {
  test("parking and domain-sale hosts, and their subdomains, are parking", () => {
    for (const url of [
      "https://sedo.com/search/details/?domain=acme.example",
      "https://www.sedo.com/",
      "https://dan.com/buy-domain/acme.example",
      "https://www.afternic.com/forsale/acme.example",
      "https://www.hugedomains.com/domain_profile.cfm?d=acme.example",
      "http://parkingcrew.net/",
      "http://ww1.parkingcrew.net/",
      "https://www.bodis.com/",
      "https://above.com/",
      "https://www.godaddy.com/forsale/acme.example",
      "https://www.godaddy.com/en-gb/forsale/acme.example",
      "https://www.godaddy.com/domainsearch/find?domainToCheck=acme.example",
    ]) {
      expect(isParkingUrl(url)).toBe(true);
    }
  });

  test("other GoDaddy pages, lookalike hosts and ordinary sites are not parking", () => {
    for (const url of [
      "https://www.godaddy.com/",
      "https://www.godaddy.com/hosting",
      "https://notsedo.com/",
      "https://sedo.com.example/",
      "https://acme.example/",
      "not a url",
    ]) {
      expect(isParkingUrl(url)).toBe(false);
    }
  });
});
