import { beforeEach, describe, expect, test } from "bun:test";
import { testApp } from "./helpers";

type App = Awaited<ReturnType<typeof testApp>>["app"];

let app: App;

const send = (method: string, path: string, body?: unknown) =>
  app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

beforeEach(async () => {
  ({ app } = await testApp());
});

describe("settings routes", () => {
  test("lead settings default to 21 days and keep a saved value", async () => {
    const read = async () => (await (await send("GET", "/settings/leads")).json()) as unknown;
    expect(await read()).toEqual({ probablyColdDays: 21 });
    expect((await send("PUT", "/settings/leads", { probablyColdDays: 30 })).status).toBe(200);
    expect(await read()).toEqual({ probablyColdDays: 30 });
  });
});
