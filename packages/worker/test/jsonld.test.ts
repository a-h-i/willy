import { describe, expect, test } from "bun:test";
import { orgDataOf } from "../src/plugins/jsonld";

const PAGE = "https://loman.example/";
const fixture = () => Bun.file(`${import.meta.dir}/fixtures/web/org-jsonld.html`).text();
const script = (data: unknown) =>
  `<script type="application/ld+json">${typeof data === "string" ? data : JSON.stringify(data)}</script>`;

describe("orgDataOf", () => {
  test("organization JSON-LD yields employees, founding date, country and founders", async () => {
    expect(orgDataOf(await fixture(), PAGE)).toEqual([
      {
        url: PAGE,
        numberOfEmployees: { min: 11, max: 50 },
        foundingDate: "2019-03-01",
        addressCountry: "PT",
        addressLocality: "Lisbon",
        founders: ["Willy Loman", "Biff Loman"],
      },
    ]);
  });

  test("an organization inside @graph is found", () => {
    const html = script({
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "WebPage", "@id": "https://loman.example/#page" },
        { "@type": ["Corporation"], numberOfEmployees: 120, foundingDate: 1949 },
      ],
    });
    expect(orgDataOf(html, PAGE)).toEqual([
      { url: PAGE, numberOfEmployees: { value: 120 }, foundingDate: "1949", founders: [] },
    ]);
  });

  test("malformed JSON-LD yields nothing", () => {
    const html = `${script('{ "@type": "Organization", "foundingDate": "2019", ')}${script("null")}`;
    expect(orgDataOf(html, PAGE)).toEqual([]);
  });

  test("a locality cut inside an emoji keeps no half of it", () => {
    const org = {
      "@type": "Organization",
      address: { addressLocality: `${"x".repeat(99)}😀` },
    };
    expect(orgDataOf(script(org), PAGE)[0]?.addressLocality).toBe("x".repeat(99));
  });

  test("twelve organization blocks yield ten and a 500-character locality is cut to 100", () => {
    const org = {
      "@type": "Organization",
      address: { addressCountry: "Portugal", addressLocality: "x".repeat(500) },
    };
    const found = orgDataOf(Array.from({ length: 12 }, () => script(org)).join("\n"), PAGE);
    expect(found).toHaveLength(10);
    expect(found[0]?.addressLocality).toHaveLength(100);
    expect(found[0]?.addressCountry).toBe("Portugal");
  });
});
