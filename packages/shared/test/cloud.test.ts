import { expect, test } from "bun:test";
import { areaOf } from "../src/cloud";

test("areaOf maps EU, UK, GCC and GLOBAL regions and unknown ones to other", () => {
  expect(areaOf("aws", "eu-central-1")).toBe("EU");
  expect(areaOf("azure", "westeurope")).toBe("EU");
  expect(areaOf("gcp", "europe-west1")).toBe("EU");
  expect(areaOf("azure", "germanywc")).toBe("EU");
  expect(areaOf("azure", "centralfrance")).toBe("EU");
  expect(areaOf("azure", "switzerlandn")).toBe("other");
  expect(areaOf("gcp", "global")).toBe("edge");
  expect(areaOf("aws", "eu-west-2")).toBe("UK");
  expect(areaOf("azure", "uksouth")).toBe("UK");
  expect(areaOf("gcp", "europe-west2")).toBe("UK");
  expect(areaOf("aws", "me-central-1")).toBe("GCC");
  expect(areaOf("azure", "uaenorth")).toBe("GCC");
  expect(areaOf("gcp", "me-central2")).toBe("GCC");
  expect(areaOf("aws", "GLOBAL")).toBe("edge");
  expect(areaOf("aws", "us-east-1")).toBe("US");
  expect(areaOf("azure", "eastus")).toBe("US");
  expect(areaOf("gcp", "us-central1")).toBe("US");
  expect(areaOf("aws", "atlantis-1")).toBe("other");
  expect(areaOf("gcp", "eu-central-1")).toBe("other");
  expect(areaOf("azure", "GLOBAL")).toBe("other");
  expect(areaOf("aws", "toString")).toBe("other");
});
