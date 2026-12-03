import { describe, expect, test } from "bun:test";
import { CLOUD_REGIONS, type CloudProvider, CloudProviderSchema, JOBS } from "@willy/shared";
import { AZURE_SERVICE_TAGS_DIR, cloudRanges } from "../src/handlers/cloud-ranges";
import aws from "./fixtures/cloud/aws-ip-ranges.json";
import awsRegions from "./fixtures/cloud/aws-regions.json";
import azureRegions from "./fixtures/cloud/azure-regions.json";
import azure from "./fixtures/cloud/azure-service-tags.json";
import gcp from "./fixtures/cloud/gcp-cloud.json";
import gcpRegions from "./fixtures/cloud/gcp-regions.json";

const signal = new AbortController().signal;
const log = () => {};
const NOW = new Date("2026-12-03T08:00:00Z");

function fakeFetch(respond: (url: string) => Response) {
  const calls: string[] = [];
  const fetch = (async (url: string | URL | Request) => {
    calls.push(String(url));
    return respond(String(url));
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const ctx = (fetch: typeof globalThis.fetch) => ({
  signal,
  log,
  fetch,
  spacingMs: 0,
  now: () => NOW,
});
const azureUrl = (day: string) =>
  `https://download.microsoft.com/download/${AZURE_SERVICE_TAGS_DIR}/ServiceTags_Public_${day}.json`;

describe("cloudRanges", () => {
  test("AWS keeps only AMAZON prefixes with their region, v4 and v6", async () => {
    const { fetch, calls } = fakeFetch(() => json(aws));

    const result = await cloudRanges({ provider: "aws" }, ctx(fetch));

    expect(calls).toEqual(["https://ip-ranges.amazonaws.com/ip-ranges.json"]);
    expect(result).toEqual({
      provider: "aws",
      version: "1764460995",
      ranges: [
        { prefix: "3.120.0.0/14", region: "eu-central-1", service: "AMAZON" },
        { prefix: "3.8.0.0/14", region: "eu-west-2", service: "AMAZON" },
        { prefix: "3.28.0.0/15", region: "me-central-1", service: "AMAZON" },
        { prefix: "52.94.76.0/22", region: "us-east-1", service: "AMAZON" },
        { prefix: "52.46.0.0/18", region: "GLOBAL", service: "AMAZON" },
        { prefix: "2a05:d014::/36", region: "eu-central-1", service: "AMAZON" },
        { prefix: "2a05:d01c::/36", region: "eu-west-2", service: "AMAZON" },
      ],
    });
    expect(JOBS.cloud_ranges.result.parse(result)).toEqual(result);
  });

  test("Azure takes the newest dated file within 14 days, stepping over 400 and 404 answers", async () => {
    const { fetch, calls } = fakeFetch((url) => {
      if (url.endsWith("_20261203.json")) return new Response("", { status: 400 });
      if (url.endsWith("_20261202.json")) return new Response("", { status: 404 });
      return json(azure);
    });

    const result = await cloudRanges({ provider: "azure" }, ctx(fetch));

    expect(calls).toEqual([azureUrl("20261203"), azureUrl("20261202"), azureUrl("20261201")]);
    expect(result.version).toBe("428");
    expect(result.ranges).toEqual([
      { prefix: "13.69.0.0/17", region: "westeurope", service: "AzureCloud" },
      { prefix: "20.50.0.0/18", region: "westeurope", service: "AzureCloud" },
      { prefix: "2603:1020:200::/46", region: "westeurope", service: "AzureCloud" },
      { prefix: "51.104.0.0/15", region: "uksouth", service: "AzureCloud" },
      { prefix: "2603:1020:700::/47", region: "uksouth", service: "AzureCloud" },
      { prefix: "20.38.124.0/23", region: "uaenorth", service: "AzureCloud" },
      { prefix: "40.120.64.0/18", region: "uaenorth", service: "AzureCloud" },
      { prefix: "13.68.128.0/17", region: "eastus", service: "AzureCloud" },
    ]);
  });

  test("no Azure file within 14 days fails", async () => {
    const { fetch, calls } = fakeFetch(() => new Response("", { status: 404 }));

    await expect(cloudRanges({ provider: "azure" }, ctx(fetch))).rejects.toThrow(
      "no Azure service tags file",
    );
    expect(calls).toHaveLength(15);
    expect(calls.at(-1)).toBe(azureUrl("20261119"));
  });

  test("a file with host bits set, an invalid prefix and a duplicate stores the rest once", async () => {
    const file = {
      syncToken: "1764489662519",
      prefixes: [
        { ipv4Prefix: "34.1.208.5/20", service: "Google Cloud", scope: "europe-west1" },
        { ipv4Prefix: "not-a-prefix", service: "Google Cloud", scope: "europe-west1" },
        { ipv4Prefix: "10.0.0.0/33", service: "Google Cloud", scope: "europe-west1" },
        { ipv4Prefix: "34.1.208.0/20", service: "Google Cloud", scope: "europe-west1" },
        { ipv4Prefix: "34.1.208.0/20", service: "Google Cloud", scope: "europe-west2" },
        { ipv6Prefix: "2600:1900:4010:0:0::1/44", service: "Google Cloud", scope: "europe-west1" },
        { ipv6Prefix: "2600:1900:4010::/44", service: "Google Cloud", scope: "europe-west1" },
        { ipv6Prefix: "2600:zz::/44", service: "Google Cloud", scope: "europe-west1" },
      ],
    };
    const { fetch, calls } = fakeFetch(() => json(file));

    const result = await cloudRanges({ provider: "gcp" }, ctx(fetch));

    expect(calls).toEqual(["https://www.gstatic.com/ipranges/cloud.json"]);
    expect(result).toEqual({
      provider: "gcp",
      version: "1764489662519",
      ranges: [
        { prefix: "34.1.208.0/20", region: "europe-west1", service: "Google Cloud" },
        { prefix: "34.1.208.0/20", region: "europe-west2", service: "Google Cloud" },
        { prefix: "2600:1900:4010::/44", region: "europe-west1", service: "Google Cloud" },
      ],
    });
  });

  test("a 429 or a 5xx on an Azure date fails instead of stepping to an older file", async () => {
    for (const status of [429, 503]) {
      const { fetch, calls } = fakeFetch((url) =>
        url.endsWith("_20261203.json") ? new Response("", { status }) : json(azure),
      );

      await expect(cloudRanges({ provider: "azure" }, ctx(fetch))).rejects.toThrow(
        `HTTP ${status}`,
      );
      expect(calls).toEqual([azureUrl("20261203")]);
    }
  });

  test("every region tag in the recorded files has a deliberate area", async () => {
    const files: Record<CloudProvider, unknown> = {
      aws: awsRegions,
      azure: azureRegions,
      gcp: gcpRegions,
    };
    for (const provider of CloudProviderSchema.options) {
      const { fetch } = fakeFetch(() => json(files[provider]));
      const { ranges } = await cloudRanges({ provider }, ctx(fetch));
      const known = new Set(Object.values(CLOUD_REGIONS[provider]).flat());
      const regions = [...new Set(ranges.map((r) => r.region))];

      expect(regions.length).toBeGreaterThan(20);
      expect(regions.filter((region) => !known.has(region))).toEqual([]);
    }
  });

  test("GCP keeps every prefix of cloud.json", async () => {
    const { fetch } = fakeFetch(() => json(gcp));

    const result = await cloudRanges({ provider: "gcp" }, ctx(fetch));

    expect(result.ranges.map((r) => r.region)).toEqual([
      "europe-west1",
      "europe-west2",
      "me-central2",
      "us-central1",
      "europe-west1",
      "europe-west2",
    ]);
  });
});

const live = process.env.WILLY_LIVE_TESTS === "1";
describe("live cloud ranges (WILLY_LIVE_TESTS=1)", () => {
  test.skipIf(!live)(
    "each provider's file answers and parses",
    async () => {
      for (const provider of CloudProviderSchema.options) {
        const result = await cloudRanges({ provider }, { signal, log });
        console.log(`live ${provider}: version ${result.version}, ${result.ranges.length} ranges`);
        expect(JOBS.cloud_ranges.result.parse(result).ranges.length).toBeGreaterThan(0);
      }
    },
    120_000,
  );
});
