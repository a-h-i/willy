import { describe, expect, test } from "bun:test";
import {
  type HttpTool,
  HttpToolSchema,
  httpToolSecrets,
  type JsonValue,
  renderHttpRequest,
} from "@willy/shared/engine";

const tool: HttpTool = {
  name: "http.lookup",
  description: "Looks a company up",
  inputSchema: {
    type: "object",
    properties: { domain: { type: "string" }, note: { type: "string" } },
    required: ["domain"],
  },
  sideEffect: false,
  method: "POST",
  url: "https://api.example.com/v1/companies/{{input.domain}}?q={{input.note}}",
  headers: { Authorization: "Bearer {{secret.LOOKUP_KEY}}", "X-Note": "{{input.note}}" },
  body: '{"domain": "{{input.domain}}", "note": "{{input.note}}", "nested": {"key": "{{secret.LOOKUP_KEY}}"}}',
  findingMap: [{ kind: "company.size", value: "/response/body/size", url: "/request/url" }],
};

const refusedAt = (patch: Partial<Record<keyof HttpTool, unknown>>) => {
  const result = HttpToolSchema.safeParse({ ...tool, ...patch });
  expect(result.success).toBe(false);
  return result.error?.issues.map((i) => i.path.join(".")) ?? [];
};

describe("HttpToolSchema", () => {
  test("accepts a tool with input and secret placeholders", () => {
    expect(HttpToolSchema.parse(tool)).toEqual(tool);
    expect(HttpToolSchema.safeParse({ ...tool, method: "GET", body: null }).success).toBe(true);
  });

  test("refuses a name outside the http. prefix", () => {
    expect(refusedAt({ name: "enrich.lookup" })).toEqual(["name"]);
    expect(refusedAt({ name: "http." })).toEqual(["name"]);
  });

  test("refuses an unknown method", () => {
    expect(refusedAt({ method: "HEAD" })).toEqual(["method"]);
  });

  test("refuses a placeholder that is neither input nor secret", () => {
    expect(refusedAt({ url: "https://api.example.com/{{env.HOME}}" })).toEqual(["url"]);
    expect(refusedAt({ headers: { "X-A": "{{ input.domain }}" } })).toEqual(["headers.X-A"]);
    expect(refusedAt({ headers: { "X-A": "{{secret.lower}}" } })).toEqual(["headers.X-A"]);
    expect(refusedAt({ headers: { "X-A": "{{input.domain" } })).toEqual(["headers.X-A"]);
  });

  test("refuses an input placeholder the input schema does not declare", () => {
    expect(refusedAt({ url: "https://api.example.com/{{input.other}}" })).toEqual(["url"]);
    expect(refusedAt({ body: '{"a": "{{input.other}}"}' })).toEqual(["body"]);
  });

  test("refuses a URL that is not http(s), or whose scheme or host is a placeholder", () => {
    expect(refusedAt({ url: "ftp://api.example.com/x" })).toEqual(["url"]);
    expect(refusedAt({ url: "{{input.domain}}/x" })).toEqual(["url"]);
    expect(refusedAt({ url: "https://{{input.domain}}/x" })).toEqual(["url"]);
    expect(refusedAt({ url: "https://api.{{input.domain}}/x" })).toEqual(["url"]);
    expect(refusedAt({ url: "https://api.example.com{{input.domain}}" })).toEqual(["url"]);
  });

  test("refuses a secret in the URL", () => {
    expect(refusedAt({ url: "https://api.example.com/x?key={{secret.LOOKUP_KEY}}" })).toEqual([
      "url",
    ]);
  });

  test("refuses a body that is not JSON once its placeholders are empty", () => {
    expect(refusedAt({ body: '{"n": {{input.domain}}}' })).toEqual(["body"]);
    expect(refusedAt({ body: "not json" })).toEqual(["body"]);
  });

  test("a body placeholder outside a JSON string must be a number, integer or boolean input", () => {
    const typed = {
      ...tool,
      inputSchema: {
        type: "object",
        properties: {
          domain: { type: "string" },
          note: { type: "string" },
          limit: { type: "integer" },
          exact: { type: "boolean" },
        },
      },
    };
    const parse = (body: string) => HttpToolSchema.safeParse({ ...typed, body });
    expect(parse('{"limit": {{input.limit}}, "exact": {{input.exact}}}').success).toBe(true);
    expect(parse('{"q": "{{input.domain}}"}').success).toBe(true);
    expect(parse("[{{input.domain}}]").error?.issues.map((i) => i.message)).toEqual([
      "input.domain is outside a JSON string, so it must be a number, integer or boolean property",
    ]);
    expect(parse('{"k": {{secret.LOOKUP_KEY}}}').error?.issues.map((i) => i.message)).toEqual([
      "secret.LOOKUP_KEY must be inside a JSON string",
    ]);
  });

  test("an empty finding map is allowed only for a side-effect tool", () => {
    expect(HttpToolSchema.safeParse({ ...tool, findingMap: [], sideEffect: true }).success).toBe(
      true,
    );
    const result = HttpToolSchema.safeParse({ ...tool, findingMap: [] });
    expect(result.error?.issues.map((i) => [i.path.join("."), i.message])).toEqual([
      ["findingMap", "a tool without a side effect maps at least one finding"],
    ]);
  });

  test("refuses a body on GET", () => {
    expect(refusedAt({ method: "GET" })).toEqual(["body"]);
  });

  test("refuses more than 20 headers, a bad header name and content-type", () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-${i}`, "v"]));
    expect(refusedAt({ headers: many })).toEqual(["headers"]);
    expect(refusedAt({ headers: { "Bad Name": "v" } })).toEqual(["headers.Bad Name"]);
    expect(refusedAt({ headers: { "Content-Type": "text/plain" } })).toEqual([
      "headers.Content-Type",
    ]);
  });

  test("refuses an input schema that does not compile", () => {
    const inputSchema = { ...tool.inputSchema, not: { required: ["b"] } };
    expect(refusedAt({ inputSchema })).toEqual(["inputSchema"]);
  });

  test("refuses fromPrompt in the finding map", () => {
    const findingMap = [{ ...tool.findingMap[0], fromPrompt: true }];
    expect(refusedAt({ findingMap })).toEqual(["findingMap.0.fromPrompt"]);
  });
});

describe("httpToolSecrets", () => {
  test("names each secret the tool reads once", () => {
    expect(httpToolSecrets(tool)).toEqual(["LOOKUP_KEY"]);
  });
});

describe("renderHttpRequest", () => {
  const secret = (name: string) => (name === "LOOKUP_KEY" ? 'k"e\\y' : undefined);

  test("percent-encodes URL placeholders, renders headers as text and escapes the body", () => {
    const input = { domain: "a b?c.com", note: 'say "hi"\t&more' };
    const rendered = renderHttpRequest(tool, input, secret);
    expect(rendered.method).toBe("POST");
    expect(rendered.url).toBe(
      "https://api.example.com/v1/companies/a%20b%3Fc.com?q=say%20%22hi%22%09%26more",
    );
    expect(rendered.headers).toEqual({
      Authorization: 'Bearer k"e\\y',
      "X-Note": 'say "hi"\t&more',
      "content-type": "application/json",
    });
    expect(JSON.parse(rendered.body ?? "")).toEqual({
      domain: "a b?c.com",
      note: 'say "hi"\t&more',
      nested: { key: 'k"e\\y' },
    });
  });

  test("renders a missing input as empty and sends no body without one", () => {
    const get = { ...tool, method: "GET" as const, body: null, headers: {} };
    const rendered = renderHttpRequest(get, { domain: "acme.com" }, secret);
    expect(rendered).toEqual({
      method: "GET",
      url: "https://api.example.com/v1/companies/acme.com?q=",
      headers: {},
      body: null,
    });
  });

  test("throws naming the tool and a header whose value would hold a line break", () => {
    expect(() =>
      renderHttpRequest(tool, { domain: "acme.com", note: "a\r\nX: y" }, secret),
    ).toThrow("tool http.lookup: header X-Note would hold a line break");
  });

  test("throws naming the tool and a secret that is not set", () => {
    expect(() => renderHttpRequest(tool, { domain: "acme.com" }, () => undefined)).toThrow(
      "tool http.lookup: secret LOOKUP_KEY is not set",
    );
  });

  test("refuses a path value that is . or .. or holds a slash, before or after decoding", () => {
    for (const domain of [".", "..", "a/b", "%2E%2e", "a%2Fb"]) {
      expect(() => renderHttpRequest(tool, { domain }, secret)).toThrow(
        "tool http.lookup: input.domain cannot be a path segment",
      );
    }
  });

  test("refuses an empty or missing path value", () => {
    for (const input of [{ domain: "" }, {}, { domain: null }] as JsonValue[]) {
      expect(() => renderHttpRequest(tool, input, secret)).toThrow(
        "tool http.lookup: input.domain cannot be an empty path segment",
      );
    }
  });

  test("renders an unquoted body value only as the primitive its property names", () => {
    const counted: HttpTool = {
      ...tool,
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" }, limit: { type: "integer" } },
      },
      body: '{"limit": {{input.limit}}}',
    };
    const body = (limit: JsonValue) =>
      renderHttpRequest(counted, { domain: "acme.com", limit }, secret).body;
    expect(body(5)).toBe('{"limit": 5}');
    for (const limit of ["1,{}", 1.5, true, null]) {
      expect(() => body(limit)).toThrow("tool http.lookup: input.limit must be an integer");
    }
  });

  test("an absent input named like an object member renders as missing", () => {
    const member: HttpTool = {
      ...tool,
      inputSchema: {
        type: "object",
        properties: { domain: { type: "string" }, valueOf: { type: "string" } },
      },
      url: "https://api.example.com/v1/{{input.domain}}?v={{input.valueOf}}",
      headers: { "X-V": "[{{input.valueOf}}]" },
      body: null,
      method: "GET",
    };
    const rendered = renderHttpRequest(member, { domain: "acme.com" }, secret);
    expect(rendered.url).toBe("https://api.example.com/v1/acme.com?v=");
    expect(rendered.headers["X-V"]).toBe("[]");
  });

  test("lets a query value be .. or hold a slash", () => {
    const rendered = renderHttpRequest(tool, { domain: "acme.com", note: "../a/b" }, secret);
    expect(rendered.url).toBe("https://api.example.com/v1/companies/acme.com?q=..%2Fa%2Fb");
  });

  test("throws naming the tool and the field of a value that cannot be encoded", () => {
    expect(() => renderHttpRequest(tool, { domain: "\uD800" }, secret)).toThrow(
      "tool http.lookup: input.domain cannot be sent",
    );
  });
});
