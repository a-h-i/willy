import { expect, test } from "bun:test";
import { signalKey } from "../src/signals";

test("signal key ignores case, whitespace and non-identity fields", () => {
  const a = signalKey({ type: "tech", value: { name: " React ", version: "18" } });
  const b = signalKey({ type: "tech", value: { name: "react", version: "19" } });
  expect(a).toBe("tech:react");
  expect(b).toBe("tech:react");
});

test("job post key includes board, title and location", () => {
  const post = (location?: string) =>
    signalKey({
      type: "job_post",
      value: { board: "lever", title: "SRE ", location, keywords: ["k8s"] },
    });
  expect(post("Berlin")).toBe("job_post:lever|sre|berlin");
  expect(post()).toBe("job_post:lever|sre|");
});
