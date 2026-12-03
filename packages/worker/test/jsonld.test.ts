import { describe, expect, test } from "bun:test";
import { orgDataOf, orgNameOf } from "../src/plugins/jsonld";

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

  test("JSON-LD knowsAbout, naics and description land in the organization's data", () => {
    const org = {
      "@type": "ProfessionalService",
      description: `  Freight  forwarding\n for New England. ${"x".repeat(400)}`,
      keywords: "logistics, freight, , customs brokerage",
      knowsAbout: [
        "Cold chain",
        { "@type": "Thing", name: "Warehousing" },
        "https://en.wikipedia.org/wiki/Logistics",
        ...Array.from({ length: 12 }, (_, i) => `topic ${i}`),
      ],
      naics: "488510",
      isicV4: 5229,
    };
    const [found] = orgDataOf(script(org), PAGE);
    expect(found?.description).toStartWith("Freight forwarding for New England. xxx");
    expect(found?.description).toHaveLength(300);
    expect(found?.keywords).toEqual(["logistics", "freight", "customs brokerage"]);
    expect(found?.knowsAbout).toEqual([
      "Cold chain",
      "Warehousing",
      ...Array.from({ length: 8 }, (_, i) => `topic ${i}`),
    ]);
    expect(found?.naics).toBe("488510");
    expect(found?.isicV4).toBe("5229");
  });

  test("an organization with only keywords is kept", () => {
    expect(orgDataOf(script({ "@type": "Organization", keywords: ["haulage"] }), PAGE)).toEqual([
      { url: PAGE, founders: [], keywords: ["haulage"] },
    ]);
  });
});

describe("orgNameOf", () => {
  const HOME = "https://acme-tools.io/";

  test("the organization on the page's own domain names it, ahead of an earlier partner", () => {
    const html =
      script({ "@type": "Organization", name: "Partner Co", url: "https://partner.example" }) +
      script({ "@type": "Organization", name: "Acme Tools", url: "https://acme-tools.io" });
    expect(orgNameOf(html, HOME)).toBe("Acme Tools");
  });

  test("without one on its domain, the first organization names it", () => {
    const html = script({
      "@graph": [
        { "@type": "WebSite", name: "Acme site" },
        { "@type": "Corporation", name: " Acme  Tools ", url: "https://elsewhere.example" },
        { "@type": "Organization", name: "Second" },
      ],
    });
    expect(orgNameOf(html, HOME)).toBe("Acme Tools");
  });

  test("a page without organization nodes gives no name", () => {
    expect(orgNameOf(script({ "@type": "WebSite", name: "Acme" }), HOME)).toBeUndefined();
    expect(orgNameOf("<html></html>", HOME)).toBeUndefined();
  });

  test("a name-only organization still gives no organization data", () => {
    expect(orgDataOf(script({ "@type": "Organization", name: "Acme Tools" }), HOME)).toEqual([]);
  });
});
