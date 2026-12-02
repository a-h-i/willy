import { describe, expect, test } from "bun:test";
import { numberBetween } from "../src/numbers";

const messages = (schema: ReturnType<typeof numberBetween>, value: number) =>
  schema.safeParse(value).error?.issues.map((i) => i.message);

describe("numberBetween", () => {
  test("a fraction out of range for a whole-number field gives one message", () => {
    const schema = numberBetween(1, 10, { whole: true });
    expect(messages(schema, 100.5)).toEqual(["Use a whole number from 1 to 10"]);
    expect(messages(schema, 0.5)).toEqual(["Use a whole number from 1 to 10"]);
  });

  test("large bounds are written with thousands separators", () => {
    const schema = numberBetween(1, 525_600, { whole: true });
    expect(messages(schema, 0)).toEqual(["Use a whole number from 1 to 525,600"]);
  });

  test("a value in range passes", () => {
    expect(numberBetween(0, 1).safeParse(0.5).success).toBe(true);
  });
});
