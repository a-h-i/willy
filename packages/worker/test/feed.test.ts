import { describe, expect, test } from "bun:test";
import { PostItemSchema } from "@willy/shared";
import { parseFeed } from "../src/plugins/feed";

const fixture = (name: string) => Bun.file(`${import.meta.dir}/fixtures/posts/${name}`).text();
const LONG = Array.from({ length: 20 }, () => "Selling is about the smile and the shoeshine.").join(
  " ",
);

describe("parseFeed", () => {
  test("an RSS feed yields title, link, author, date and the first 500 chars of text", async () => {
    const items = parseFeed(await fixture("rss.xml"), "https://acme.example/feed.xml");

    expect(items).toEqual([
      {
        url: "https://acme.example/blog/new-england",
        title: "Territory & New England: what we learned",
        author: "Willy Loman",
        text: LONG.slice(0, 500),
        publishedAt: "2026-11-10T09:30:00.000Z",
        platform: "blog",
        companyFeed: true,
      },
      {
        url: "https://acme.example/blog/salary",
        title: "Ninety-seven dollars a week",
        author: "Biff Loman",
        text: "A short note on pay.",
        publishedAt: "2026-03-02T08:00:00.000Z",
        platform: "blog",
        companyFeed: true,
      },
      {
        url: "https://acme.example/blog/undated",
        title: "Undated note",
        text: "No date on this one.",
        platform: "blog",
        companyFeed: true,
      },
    ]);
    for (const item of items) expect(PostItemSchema.parse(item)).toEqual(item);
  });

  test("an Atom feed likewise", async () => {
    const items = parseFeed(await fixture("atom.xml"), "https://acme.example/eng/atom.xml");

    expect(items).toEqual([
      {
        url: "https://acme.example/eng/boston",
        title: "Boston rollout",
        author: "Happy Loman",
        text: LONG.slice(0, 500),
        publishedAt: "2026-11-20T12:00:00.000Z",
        platform: "blog",
        companyFeed: true,
      },
      {
        url: "https://acme.example/eng/road",
        title: "Notes from the road",
        text: "Short summary.",
        publishedAt: "2026-06-01T08:00:00.000Z",
        platform: "blog",
        companyFeed: true,
      },
    ]);
  });

  test("malformed XML yields no items and no throw", () => {
    const broken = [
      "<rss><channel><item><title>Broken</title><link>https://acme.example/x</link>",
      "<feed><entry><title>Half",
      "{ not xml at all",
      "<html><body><item><link>https://acme.example/x</link></item></body></html>",
      `<rss>${"<item>".repeat(50_000)}`,
      "",
    ];
    for (const xml of broken) expect(parseFeed(xml, "https://acme.example/feed")).toEqual([]);
  });

  test("a 1 MiB hostile field is cut before its markup is stripped and parses fast", () => {
    const MIB = 1024 * 1024;
    const xml = `<rss><channel>
      <item><title>Angles</title><link>https://acme.example/a</link><description>${"<".repeat(MIB)}</description></item>
      <item><title>Open</title><link>https://acme.example/b</link><content:encoded><![CDATA[${"x".repeat(MIB)}</content:encoded></item>
    </channel></rss>`;
    const started = performance.now();
    const items = parseFeed(xml, "https://acme.example/feed");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(items.map((i) => [i.url, i.text.length <= 500])).toEqual([
      ["https://acme.example/a", true],
      ["https://acme.example/b", true],
    ]);
    expect(items[1]?.text).toStartWith("x");
  });

  test("fields over their limits are cut and a link that is not http(s) drops the item", () => {
    const xml = `<rss><channel>
      <item><title>${"t".repeat(400)}</title><link>https://acme.example/a</link><dc:creator>${"a".repeat(200)}</dc:creator></item>
      <item><title>Script</title><link>javascript:alert(1)</link></item>
    </channel></rss>`;
    const [item, ...rest] = parseFeed(xml, "https://acme.example/feed");
    expect(rest).toEqual([]);
    expect(item?.title).toHaveLength(300);
    expect(item?.author).toHaveLength(120);
  });
});
