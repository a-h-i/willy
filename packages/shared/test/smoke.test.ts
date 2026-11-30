import { expect, test } from "bun:test";
import { VERSION } from "../src/index";

test("exports the version", () => {
  expect(VERSION).toBe("0.1.0");
});
