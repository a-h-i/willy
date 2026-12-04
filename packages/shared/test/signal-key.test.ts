import { expect, test } from "bun:test";
import { signalKey } from "../src/signals";

const SITE = "https://example.com";

test("signal key ignores case, whitespace and non-identity fields", () => {
  const a = signalKey({ type: "tech", url: SITE, value: { name: " React ", version: "18" } });
  const b = signalKey({ type: "tech", url: SITE, value: { name: "react", version: "19" } });
  expect(a).toBe("tech:react");
  expect(b).toBe("tech:react");
});

test("job post key includes board, title and location", () => {
  const post = (location?: string) =>
    signalKey({
      type: "job_post",
      url: SITE,
      value: { board: "lever", title: "SRE ", location, keywords: ["k8s"] },
    });
  expect(post("Berlin")).toBe("job_post:lever|sre|berlin");
  expect(post()).toBe("job_post:lever|sre|");
});

test("fact keys carry their value, a leader its name and a post its URL with the case kept", () => {
  const sources = ["https://acme.example/about"];
  const provider = "site" as const;
  const key = (type: string, value: object, url = SITE) =>
    signalKey({ type, url, value } as Parameters<typeof signalKey>[0]);
  expect(key("team_size", { count: 2000, provider, sources })).toBe("team_size:2000");
  expect(key("headquarters", { country: "pt", provider, sources })).toBe("headquarters:pt");
  expect(key("founded", { year: 2019, provider, sources })).toBe("founded:2019");
  expect(key("leader", { name: " Ada Lovelace ", role: "founder", provider, sources })).toBe(
    "leader:ada lovelace",
  );
  expect(
    key(
      "post",
      { platform: "blog", title: "t", role: "company" },
      " https://blog.acme.example/Launch ",
    ),
  ).toBe("post:https://blog.acme.example/Launch");
});

test("one provider on two hosts gives two keys", () => {
  const key = (host: string) =>
    signalKey({ type: "hosting", url: SITE, value: { provider: "Vercel", host } });
  expect(key("acme.io")).toBe("hosting:vercel|acme.io");
  expect(key("app.acme.io")).toBe("hosting:vercel|app.acme.io");
});
