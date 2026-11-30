import { describe, expect, test } from "bun:test";
import { registrableDomain } from "../src/companies/domain";

describe("registrableDomain", () => {
  test("strips scheme, www and path", () => {
    expect(registrableDomain("https://www.Acme.example/about")).toEqual({ domain: "acme.example" });
  });

  test("strips port and accepts bare hosts", () => {
    expect(registrableDomain("WWW.Acme.example:8080")).toEqual({ domain: "acme.example" });
  });

  test("co.uk style suffixes keep two labels", () => {
    expect(registrableDomain("shop.acme.co.uk")).toEqual({ domain: "acme.co.uk" });
  });

  test("hosting subdomains are not company domains", () => {
    expect(registrableDomain("https://foo.vercel.app")).toEqual({ reason: "no_company_domain" });
    expect(registrableDomain("acme.github.io")).toEqual({ reason: "no_company_domain" });
  });

  test("code hosts are not company domains", () => {
    expect(registrableDomain("https://github.com/acme/x")).toEqual({
      reason: "no_company_domain",
    });
    expect(registrableDomain("gist.github.com")).toEqual({ reason: "no_company_domain" });
  });

  test("ip is no_domain", () => {
    expect(registrableDomain("http://192.168.0.1/x")).toEqual({ reason: "no_domain" });
    expect(registrableDomain("[::1]")).toEqual({ reason: "no_domain" });
  });

  test("unparseable input is no_domain", () => {
    expect(registrableDomain("")).toEqual({ reason: "no_domain" });
    expect(registrableDomain("localhost")).toEqual({ reason: "no_domain" });
  });

  test("unicode and punycode spellings give one ascii domain", () => {
    expect(registrableDomain("www.bücher.de")).toEqual({ domain: "xn--bcher-kva.de" });
    expect(registrableDomain("https://xn--bcher-kva.de/x")).toEqual({ domain: "xn--bcher-kva.de" });
  });
});
